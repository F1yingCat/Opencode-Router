/**
 * Routing helpers for the OpenCode Go gateway: endpoint recognition, normal
 * model policy, model-aware attempt payload rewriting, free-model failover
 * classification and Retry-After parsing, and the in-memory free-model pool.
 *
 * Everything here is pure or closure-local: no I/O and no logging. The free
 * pool keeps cooldown/degraded state in memory and delegates any persistence
 * of learned region/training unavailability to an injected availability store.
 * Request bodies, query strings, and credentials are never echoed into errors
 * or stored beyond the returned values.
 */

const JSON_BODY_PROTOCOLS = new Set([
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
])

// A single optional trailing slash is ignored for path matching.
const GEMINI_ROUTE =
  /^\/google\/v1beta\/models\/([^/]+):(?:generateContent|streamGenerateContent)$/
const GEMINI_REWRITE =
  /^(\/google\/v1beta\/models\/)[^/]+(:(?:generateContent|streamGenerateContent))(\/?)$/

const NORMAL_MODEL_NOT_CONFIGURED_MESSAGE =
  'Normal model is not configured. Select an enabled default model in the dashboard.'
const NO_FREE_MODELS_MESSAGE =
  'No free models are configured. Enable a free model in the dashboard.'
const FREE_MODELS_COOLING_MESSAGE = 'All free models are cooling down. Try again later.'
const FREE_MODELS_UNAVAILABLE_MESSAGE =
  'All enabled free models are marked unavailable (region or training restriction). Clear the local unavailable marks in the dashboard to retry.'
const UPSTREAM_FAILED_MESSAGE = 'Upstream request failed'

const COOLDOWN_STATUSES = new Set([402, 403, 404, 429])
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504])

const DELAY_SECONDS = /^\d+$/
const IMF_FIXDATE = /^[A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT$/i
const RFC850_DATE = /^[A-Za-z]{6,9},\s+\d{1,2}-[A-Za-z]{3}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+GMT$/i
const ASCTIME_DATE = /^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/i

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function stripOneTrailingSlash(pathname) {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
}

/**
 * True for the OpenAI-compatible model listing endpoint
 * `GET /openai/v1/models` (a single trailing slash is ignored). Free keys get
 * a local list of enabled free-queue models at this path; normal and legacy
 * modes keep forwarding it upstream transparently.
 */
export function isOpenAiModelListRequest({ method, pathname } = {}) {
  if (typeof method !== 'string' || method.toUpperCase() !== 'GET') return false
  if (typeof pathname !== 'string') return false
  return stripOneTrailingSlash(pathname) === '/openai/v1/models'
}

function extractBodyModel(bodyJson) {
  if (!isPlainObject(bodyJson)) return null
  const model = bodyJson.model
  return typeof model === 'string' && model !== '' ? model : null
}

function decodeModelSegment(segment) {
  if (typeof segment !== 'string' || segment === '') return null
  try {
    const decoded = decodeURIComponent(segment)
    return decoded === '' ? null : decoded
  } catch {
    return null
  }
}

function toBuffer(value) {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  return null
}

function rewriteGeminiPathname(pathname, targetModel) {
  const match = GEMINI_REWRITE.exec(pathname)
  if (match === null) return pathname
  return `${match[1]}${encodeURIComponent(targetModel)}${match[2]}${match[3]}`
}

function currentMs(nowMs) {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
}

function parseHttpDateMs(text) {
  if (IMF_FIXDATE.test(text) || RFC850_DATE.test(text)) {
    const parsed = Date.parse(text)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (ASCTIME_DATE.test(text)) {
    // asctime carries no zone; HTTP defines it as GMT.
    const parsed = Date.parse(`${text} GMT`)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Classify an HTTP method, pathname, query string, and (when available) parsed
 * JSON body into a routing decision.
 *
 * The returned `pathname` and `search` are the inputs, unchanged: callers can
 * forward them as-is (or hand the whole result to `buildAttemptPayload`).
 * `requestedModel` is extracted for every recognized generation route:
 * - JSON-body protocols read a non-empty string `body.model` verbatim (no
 *   trimming); when `bodyJson` is null (first pass, before buffering) it is
 *   null.
 * - Gemini reads the path model segment and percent-decodes it; malformed
 *   percent-encoding yields null.
 * - Passthrough routes always report null.
 *
 * `freeKeyAllowed` is true for recognized generation routes,
 * `GET /v1/models`, and `GET /openai/v1/models` (a single trailing slash is
 * ignored).
 */
export function recognizeRequest({ method, pathname, search = '', bodyJson = null } = {}) {
  const rawPathname = typeof pathname === 'string' ? pathname : ''
  const rawSearch = typeof search === 'string' ? search : ''
  const upperMethod = typeof method === 'string' ? method.toUpperCase() : ''
  const matchedPathname = stripOneTrailingSlash(rawPathname)

  if (upperMethod === 'POST') {
    let protocol = null
    let modelLocation = null
    let modelSegment = null

    if (matchedPathname === '/openai/v1/chat/completions') {
      protocol = 'openai-chat'
      modelLocation = 'body'
    } else if (matchedPathname === '/openai/v1/responses') {
      protocol = 'openai-responses'
      modelLocation = 'body'
    } else if (matchedPathname === '/anthropic/v1/messages') {
      protocol = 'anthropic-messages'
      modelLocation = 'body'
    } else {
      const gemini = GEMINI_ROUTE.exec(matchedPathname)
      if (gemini !== null) {
        protocol = 'gemini'
        modelLocation = 'path'
        modelSegment = gemini[1]
      }
    }

    if (protocol !== null) {
      return {
        generation: true,
        freeKeyAllowed: true,
        protocol,
        modelLocation,
        requestedModel:
          modelLocation === 'body'
            ? extractBodyModel(bodyJson)
            : decodeModelSegment(modelSegment),
        pathname: rawPathname,
        search: rawSearch,
      }
    }
  }

  return {
    generation: false,
    freeKeyAllowed:
      (upperMethod === 'GET' && matchedPathname === '/v1/models')
      || isOpenAiModelListRequest({ method: upperMethod, pathname: rawPathname }),
    protocol: 'passthrough',
    modelLocation: null,
    requestedModel: null,
    pathname: rawPathname,
    search: rawSearch,
  }
}

/**
 * Apply the normal-key model policy: honor an allowlisted requested model;
 * otherwise fall back to an allowlisted default; otherwise fail closed with
 * 503 `normal_model_not_configured`.
 *
 * `normalEnabled` entries that are not non-empty strings are ignored. A
 * requested model must match an enabled entry exactly (no trimming) to be
 * honored.
 */
export function resolveNormalModel(requestedModel, modelsConfig) {
  const config = isPlainObject(modelsConfig) ? modelsConfig : {}
  const enabled = new Set()
  for (const id of Array.isArray(config.normalEnabled) ? config.normalEnabled : []) {
    if (typeof id === 'string' && id !== '') enabled.add(id)
  }
  const defaultId =
    typeof config.normalDefault === 'string' && config.normalDefault !== ''
      ? config.normalDefault
      : null

  if (
    typeof requestedModel === 'string'
    && requestedModel !== ''
    && enabled.has(requestedModel)
  ) {
    return { model: requestedModel }
  }
  if (defaultId !== null && enabled.has(defaultId)) {
    return { model: defaultId }
  }
  return {
    error: {
      status: 503,
      code: 'normal_model_not_configured',
      message: NORMAL_MODEL_NOT_CONFIGURED_MESSAGE,
    },
  }
}

const REASONING_REPLAY_FIELDS = [
  'reasoning_details',
  'reasoning_content',
  'reasoning_opaque',
  'reasoning',
]

/**
 * Remove assistant reasoning replay metadata from a JSON request body.
 *
 * Encrypted reasoning details are bound to the model/provider that produced
 * them. `auto` may route the same request to different free models, and a
 * replay payload produced by one model is rejected by another (for example,
 * SubQ encrypted reasoning details sent to Iceman produce a 400 Invalid
 * request). Dropping these fields from assistant messages keeps the visible
 * conversation and tool history while making the request portable across
 * candidates. Returns the original object when nothing needs to change.
 */
export function stripAssistantReasoningReplay(bodyJson) {
  if (!isPlainObject(bodyJson) || !Array.isArray(bodyJson.messages)) return bodyJson
  let changed = false
  const messages = bodyJson.messages.map((message) => {
    if (!isPlainObject(message) || message.role !== 'assistant') return message
    let cleaned = null
    for (const field of REASONING_REPLAY_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(message, field)) {
        if (cleaned === null) cleaned = { ...message }
        delete cleaned[field]
        changed = true
      }
    }
    return cleaned ?? message
  })
  return changed ? { ...bodyJson, messages } : bodyJson
}

/**
 * Build the upstream pathname/search/body for one attempt by replacing only the
 * model. Headers and every other body field are left untouched.
 *
 * - JSON-body protocols: when `targetModel` equals the route's
 *   `requestedModel`, the original body bytes are returned unchanged (same
 *   Buffer). Otherwise a shallow copy with only `model` replaced is
 *   serialized. If the parsed body is not a JSON object there is no model
 *   field to rewrite safely, so the original bytes are forwarded unchanged.
 * - Gemini: the model path segment is replaced with the percent-encoded
 *   target; the action suffix, one optional trailing slash, query string, and
 *   body bytes are preserved.
 * - Passthrough: everything is returned unchanged.
 * - With `stripReasoningReplay: true`, JSON assistant messages lose their
 *   provider-bound reasoning replay fields before the model replacement (see
 *   `stripAssistantReasoningReplay`). `auto` free routing sets this because a
 *   request replayed to a different model would otherwise carry encrypted
 *   reasoning from the previous one.
 *
 * `targetModel` must be a non-empty string for model-aware routes (JSON-body
 * protocols and Gemini); a TypeError is thrown otherwise.
 */
export function buildAttemptPayload({
  route,
  bodyBytes = null,
  bodyJson = null,
  targetModel = null,
  stripReasoningReplay = false,
} = {}) {
  if (!isPlainObject(route)) {
    throw new TypeError('buildAttemptPayload requires a route object')
  }
  const pathname = typeof route.pathname === 'string' ? route.pathname : ''
  const search = typeof route.search === 'string' ? route.search : ''
  const originalBody = toBuffer(bodyBytes)

  if (JSON_BODY_PROTOCOLS.has(route.protocol)) {
    if (typeof targetModel !== 'string' || targetModel === '') {
      throw new TypeError(
        'buildAttemptPayload requires a non-empty targetModel for generation routes',
      )
    }
    if (!isPlainObject(bodyJson)) {
      return { body: originalBody, pathname, search }
    }
    const sourceBody = stripReasoningReplay
      ? stripAssistantReasoningReplay(bodyJson)
      : bodyJson
    if (targetModel === route.requestedModel && sourceBody === bodyJson) {
      return { body: originalBody, pathname, search }
    }
    const rewritten = JSON.stringify({ ...sourceBody, model: targetModel })
    return { body: Buffer.from(rewritten, 'utf8'), pathname, search }
  }

  if (route.protocol === 'gemini') {
    if (typeof targetModel !== 'string' || targetModel === '') {
      throw new TypeError(
        'buildAttemptPayload requires a non-empty targetModel for generation routes',
      )
    }
    return {
      body: originalBody,
      pathname: rewriteGeminiPathname(pathname, targetModel),
      search,
    }
  }

  return { body: originalBody, pathname, search }
}

/**
 * Decide whether a non-2xx upstream status is retryable on the next free
 * candidate, and whether it should apply the long cooldown.
 *
 * 402/403/404/429: retry + cooldown. 500/502/503/504: retry without cooldown.
 * Everything else (including 2xx and non-numeric values): relay, no retry.
 */
export function classifyFailure(status) {
  if (typeof status !== 'number' || !Number.isFinite(status)) {
    return { retryable: false, cooldown: false }
  }
  if (COOLDOWN_STATUSES.has(status)) return { retryable: true, cooldown: true }
  if (TRANSIENT_STATUSES.has(status)) return { retryable: true, cooldown: false }
  return { retryable: false, cooldown: false }
}

const ERROR_TEXT_LIMIT = 16 * 1024
const REGION_UNAVAILABLE_PATTERNS = [
  /\bregionerror\b/i,
  /\bregion[\s_-]*(?:blocked|restricted|not[\s_-]*allowed|unavailable|not[\s_-]*available)\b/i,
  /\bnot\s+available\s+in\s+(?:your|this)\s+(?:country|region)\b/i,
  /\bmodel\b[^.]{0,60}\bnot\s+available\s+in\s+(?:your|this)\s+(?:country|region)\b/i,
]
const TRAINING_UNAVAILABLE_PATTERNS = [
  /allow\s+paid\s+endpoints\s+that\s+train\s+on\s+request\s+data/i,
  /\btraining[\s_-]*(?:consent(?:[\s_-]*(?:required|needed|missing))?|required|not[\s_-]*allowed|disabled|blocked|opt[\s_-]*in)\b/i,
  /\b(?:consent|allow|enable|permission|opt[\s_-]*in)\b[^.]{0,100}\btrain(?:ing)?\b/i,
  /\btrain(?:ing)?\b[^.]{0,100}\b(?:consent|required|disabled|blocked|not\s+allowed|not\s+enabled|permission|allow|enable)\b/i,
  /\bdata\s+training\b[^.]{0,80}\b(?:disabled|blocked|required|not\s+allowed|consent)\b/i,
]

function errorBodyText(body) {
  if (typeof body === 'string') return body.slice(0, ERROR_TEXT_LIMIT)
  if (body instanceof Uint8Array) {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(body.subarray(0, ERROR_TEXT_LIMIT))
    } catch {
      return ''
    }
  }
  if (body instanceof ArrayBuffer) {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(body, 0, Math.min(body.byteLength, ERROR_TEXT_LIMIT)))
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * Recognize a 403 upstream error body that means the model cannot be called
 * from this region or until training consent is enabled. Returns `'region'`,
 * `'training'`, or `null` for generic 403s and every other status.
 *
 * The upstream model list only exposes coarse `go.training` and
 * `go.limited_regions` flags (no country list or workspace consent state), so
 * the actual call result is the only authoritative source. Region patterns run
 * first because a region block cannot be fixed by enabling training consent.
 */
export function detectUnavailableReason(status, body) {
  if (status !== 403) return null
  const text = errorBodyText(body)
  if (text === '') return null
  if (REGION_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(text))) return 'region'
  if (TRAINING_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(text))) return 'training'
  return null
}

/**
 * Parse a Retry-After value into milliseconds of remaining wait.
 *
 * Accepts non-negative delay-seconds (digits, or a finite non-negative number)
 * and HTTP-date values (IMF-fixdate, RFC 850, and asctime, interpreted as GMT).
 * Returns 0 when the value is absent, invalid, unparseable, or already
 * elapsed. `nowMs` defaults to the current time and is only relevant to HTTP
 * dates.
 */
export function retryAfterMs(headerValue, nowMs = Date.now()) {
  let seconds = null
  let dateText = null

  if (typeof headerValue === 'number') {
    seconds = headerValue
  } else if (typeof headerValue === 'string') {
    const text = headerValue.trim()
    if (text === '') return 0
    if (DELAY_SECONDS.test(text)) {
      seconds = Number(text)
    } else {
      dateText = text
    }
  } else {
    return 0
  }

  if (seconds !== null) {
    if (!Number.isFinite(seconds) || seconds <= 0) return 0
    const delay = seconds * 1000
    return Number.isFinite(delay) ? delay : 0
  }

  const target = parseHttpDateMs(dateText)
  if (target === null) return 0
  const remaining = target - currentMs(nowMs)
  return remaining > 0 ? remaining : 0
}

function freePoolId(value) {
  if (typeof value !== 'string') return null
  const id = value.trim()
  return id === '' ? null : id
}

/**
 * Normalize configured free entries: skip malformed entries, trim ids, keep
 * the first occurrence of duplicate ids, and default a missing `enabled` to
 * true. Returns fresh objects; the input is never mutated.
 */
function normalizeFreeModels(freeModels) {
  const entries = []
  const seen = new Set()
  for (const raw of Array.isArray(freeModels) ? freeModels : []) {
    if (!isPlainObject(raw)) continue
    const id = freePoolId(raw.id)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    entries.push({ id, enabled: raw.enabled !== false })
  }
  return entries
}

function isoOrNull(ms) {
  try {
    const value = new Date(ms).toISOString()
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

function failureMessage(status) {
  if (typeof status === 'number' && Number.isFinite(status)) {
    return `Upstream returned HTTP ${status}`
  }
  return UPSTREAM_FAILED_MESSAGE
}

/**
 * Create a free-model pool. Cooldown/degraded state is per model id and per
 * pool instance; cooldowns expire based on the injected `now` clock
 * (milliseconds). Learned `region`/`training` unavailability is kept in memory
 * or delegated to an injected `availabilityStore` for persistence across
 * restarts.
 *
 * `select(freeModels)` returns `{ models: [id, ...] }` with every enabled,
 * not-unavailable, not-currently-cooling candidate in configured order, or an
 * error:
 * - `{ error: { status: 503, code: 'no_free_models', message } }` when no
 *   enabled entries exist;
 * - `{ error: { status: 503, code: 'free_models_unavailable', message } }`
 *   when every enabled entry is marked unavailable and none is merely cooling;
 * - `{ error: { status: 429, code: 'free_models_cooling', message,
 *   retryAfterSeconds } }` when at least one enabled entry is cooling and no
 *   candidate is selectable, with `retryAfterSeconds` rounded up from the
 *   nearest remaining cooldown.
 *
 * `markFailure(id, { status, cooldownMs, unavailableReason, message })`: a
 * valid `unavailableReason` (`'region'` or `'training'`) marks the model
 * unavailable and clears cooldown/degraded state; otherwise a positive finite
 * `cooldownMs` starts a cooldown (clearing any degraded flag), and anything
 * else only marks the model degraded. `lastError` is always updated: a
 * non-empty `message` string overrides the default `Upstream returned HTTP
 * <status>`/`Upstream request failed` text. `markSuccess(id)` clears cooldown,
 * degraded and unavailable state and records `lastSuccessAt`; `lastError`
 * remains as the most recent failure history until `reset()`.
 * `reset()` clears all local state, including history, and clears the injected
 * availability store. `snapshot(freeModels)` returns one entry per configured
 * model (disabled entries included) with:
 * `id, enabled, status ('ready'|'cooldown'|'degraded'|'unavailable'),
 * cooldownUntil (ISO string or null), remainingSeconds, lastError (sanitized
 * string or null), lastSuccessAt (ISO string or null), unavailableReason
 * ('region'|'training'|null), unavailableAt (ISO string or null)`. `lastError`
 * is `Upstream returned HTTP <status>` for a finite numeric status and
 * `Upstream request failed` otherwise (or the `message` supplied to
 * `markFailure`); an unavailable entry restored from the availability store
 * without in-memory history reports `Upstream returned HTTP 403`.
 */
export function createFreePool(options = {}) {
  const { now = () => Date.now(), availabilityStore = null } = options ?? {}
  if (typeof now !== 'function') {
    throw new TypeError('createFreePool requires now to be a function')
  }
  const store = availabilityStore ?? null
  if (
    store !== null
    && (
      typeof store !== 'object'
      || typeof store.get !== 'function'
      || typeof store.markUnavailable !== 'function'
      || typeof store.clear !== 'function'
      || typeof store.clearAll !== 'function'
    )
  ) {
    throw new TypeError(
      'createFreePool requires availabilityStore to provide get, markUnavailable, clear, and clearAll',
    )
  }

  const states = new Map()

  function currentMs() {
    let value
    try {
      value = now()
    } catch {
      return Date.now()
    }
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (value instanceof Date) {
      const ms = value.getTime()
      if (Number.isFinite(ms)) return ms
    }
    return Date.now()
  }

  function stateFor(id) {
    let state = states.get(id)
    if (state === undefined) {
      state = {
        cooldownUntil: null,
        degraded: false,
        lastError: null,
        lastSuccessAt: null,
        unavailable: null,
      }
      states.set(id, state)
    }
    return state
  }

  function unavailableFor(id) {
    if (store !== null) {
      try {
        const entry = store.get(id)
        if (
          entry !== null
          && typeof entry === 'object'
          && (entry.reason === 'region' || entry.reason === 'training')
        ) {
          return {
            reason: entry.reason,
            status:
              typeof entry.status === 'number' && Number.isFinite(entry.status)
                ? entry.status
                : 403,
            detectedAt: typeof entry.detectedAt === 'string' ? entry.detectedAt : null,
          }
        }
      } catch {
        // A broken store must not break selection; treat the model as unknown.
      }
      return null
    }
    const state = states.get(id)
    return state !== undefined && state.unavailable !== null ? state.unavailable : null
  }

  function activeCooldownUntil(state, at) {
    if (state === undefined) return null
    const until = state.cooldownUntil
    if (typeof until !== 'number' || !Number.isFinite(until) || until <= at) return null
    return until
  }

  function select(freeModels) {
    const enabled = normalizeFreeModels(freeModels).filter((entry) => entry.enabled)
    if (enabled.length === 0) {
      return {
        error: {
          status: 503,
          code: 'no_free_models',
          message: NO_FREE_MODELS_MESSAGE,
        },
      }
    }

    const at = currentMs()
    const models = []
    let nearestRemainingMs = null
    for (const entry of enabled) {
      if (unavailableFor(entry.id) !== null) continue
      const until = activeCooldownUntil(states.get(entry.id), at)
      if (until === null) {
        models.push(entry.id)
        continue
      }
      const remaining = until - at
      if (nearestRemainingMs === null || remaining < nearestRemainingMs) {
        nearestRemainingMs = remaining
      }
    }

    if (models.length > 0) return { models }
    if (nearestRemainingMs === null) {
      return {
        error: {
          status: 503,
          code: 'free_models_unavailable',
          message: FREE_MODELS_UNAVAILABLE_MESSAGE,
        },
      }
    }
    const retryAfterSeconds = Math.max(1, Math.ceil(nearestRemainingMs / 1000))
    return {
      error: {
        status: 429,
        code: 'free_models_cooling',
        message: FREE_MODELS_COOLING_MESSAGE,
        retryAfterSeconds,
      },
    }
  }

  function markSuccess(id) {
    const key = freePoolId(id)
    if (key === null) return
    const at = currentMs()
    const state = stateFor(key)
    state.cooldownUntil = null
    state.degraded = false
    state.unavailable = null
    state.lastSuccessAt = isoOrNull(at)
    if (store !== null) {
      try {
        store.clear(key)
      } catch {
        // Best-effort persistence; local state is already cleared.
      }
    }
  }

  function markFailure(id, failure = {}) {
    const key = freePoolId(id)
    if (key === null) return
    const {
      status = null,
      cooldownMs = 0,
      unavailableReason = null,
      message = null,
    } = isPlainObject(failure) ? failure : {}
    const at = currentMs()
    const state = stateFor(key)
    state.lastError =
      typeof message === 'string' && message.trim() !== ''
        ? message
        : failureMessage(status)
    const reason =
      unavailableReason === 'region' || unavailableReason === 'training'
        ? unavailableReason
        : null
    if (reason !== null) {
      state.cooldownUntil = null
      state.degraded = false
      if (store !== null) {
        state.unavailable = null
        try {
          store.markUnavailable(key, { reason })
        } catch {
          // Best-effort persistence; the model stays unavailable for this run
          // only if the injected store throws, which its contract avoids.
        }
      } else {
        state.unavailable = { reason, status: 403, detectedAt: isoOrNull(at) }
      }
      return
    }
    const cooldown =
      typeof cooldownMs === 'number' && Number.isFinite(cooldownMs) && cooldownMs > 0
        ? cooldownMs
        : 0
    if (cooldown > 0 && Number.isFinite(at + cooldown)) {
      state.cooldownUntil = at + cooldown
      state.degraded = false
    } else {
      state.degraded = true
    }
  }

  function reset() {
    states.clear()
    if (store !== null) {
      try {
        store.clearAll()
      } catch {
        // Best-effort persistence; local state is already cleared.
      }
    }
  }

  function snapshot(freeModels) {
    const at = currentMs()
    return normalizeFreeModels(freeModels).map(({ id, enabled }) => {
      const state = states.get(id)
      const blocked = unavailableFor(id)
      const until = blocked === null ? activeCooldownUntil(state, at) : null
      const cooling = until !== null
      let status = 'ready'
      if (blocked !== null) status = 'unavailable'
      else if (cooling) status = 'cooldown'
      else if (state !== undefined && state.degraded === true) status = 'degraded'
      let lastError =
        state !== undefined && typeof state.lastError === 'string' ? state.lastError : null
      if (lastError === null && blocked !== null) lastError = failureMessage(blocked.status)
      return {
        id,
        enabled,
        status,
        cooldownUntil: cooling ? isoOrNull(until) : null,
        remainingSeconds: cooling ? Math.ceil((until - at) / 1000) : 0,
        lastError,
        lastSuccessAt:
          state !== undefined && typeof state.lastSuccessAt === 'string'
            ? state.lastSuccessAt
            : null,
        unavailableReason: blocked !== null ? blocked.reason : null,
        unavailableAt: blocked !== null ? blocked.detectedAt : null,
      }
    })
  }

  return { select, markSuccess, markFailure, reset, snapshot }
}
