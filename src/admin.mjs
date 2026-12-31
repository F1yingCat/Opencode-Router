import { readFileSync } from 'node:fs'
import { networkInterfaces as osNetworkInterfaces } from 'node:os'
import path from 'node:path'

import { checkAdminAccess, checkAdminMutation } from './auth.mjs'
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  maskSecret,
  normalizeUpstreamBaseUrl,
  resolveUpstreamSettings,
  validateApiKey,
} from './config.mjs'
import { isFreeChatModel, refreshCatalogForConfig } from './models.mjs'
import {
  buildMonthlyForecast,
  GO_USAGE_HISTORY_FILE,
  GO_USAGE_POLL_INTERVAL_MS,
  recordMonthlyUsageSample,
} from './go-usage.mjs'

/**
 * Admin API and dashboard static hosting for the OpenCode Go gateway.
 *
 * By default everything here is reachable only from loopback with a loopback
 * `Host` header; when `OPENCODE_ADMIN_ALLOW_LAN` is enabled, private/LAN
 * clients using a private IP `Host` are also accepted. Mutations additionally require the `X-Requested-With:
 * opencode-go-proxy` CSRF header, `Content-Type: application/json`, and a
 * matching or absent `Origin`. Handling order is: access check, route/method
 * match, mutation guard, then body parsing and validation; no mutation is
 * applied before every guard has passed.
 *
 * The upstream API key is only ever exposed masked; virtual keys are returned
 * in full because the dashboard must reveal and copy them (so LAN admin access
 * is only appropriate on a trusted network). Error
 * messages are fixed sanitized strings and never echo request values, keys,
 * URLs, or stack traces.
 */

const ADMIN_MAX_BODY_BYTES = 64 * 1024
const RECENT_CALLS_LIMIT = 10
const DEFAULT_COOLDOWN_SECONDS = 600
const MAX_COOLDOWN_SECONDS = 86_400
const ALLOWED_KEY_MODES = new Set(['normal', 'free'])
const GO_USAGE_TIMEOUT_MS = 5000
const GO_USAGE_UNAVAILABLE = 'Go usage unavailable'
const WIFI_INTERFACE_PATTERN = /wi-?fi|wlan|wireless|无线/i
const ETHERNET_INTERFACE_PATTERN = /ethernet|以太网|本地连接/i

function isPrivateLanIPv4(address) {
  const parts = address.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false
  const octets = parts.map(Number)
  if (octets.some((octet) => octet < 0 || octet > 255)) return false
  const [first, second] = octets
  return (
    first === 10
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
  )
}

/**
 * Summarize the addresses a LAN client can use without exposing the host's
 * public addresses or any interface details beyond names and private IPv4
 * literals. `listenMode` tells the dashboard whether the proxy can currently
 * accept non-loopback clients:
 * - `all`: bound to a wildcard address (0.0.0.0 / ::)
 * - `lan`: bound to one of the detected private IPv4 addresses
 * - `loopback`: bound to loopback (or a non-LAN address)
 */
export function describeNetworkAccess({
  networkInterfaces = osNetworkInterfaces,
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
} = {}) {
  let interfaces = {}
  try {
    interfaces = typeof networkInterfaces === 'function' ? networkInterfaces() : {}
  } catch {
    interfaces = {}
  }

  const lanAddresses = []
  if (interfaces && typeof interfaces === 'object') {
    for (const [name, entries] of Object.entries(interfaces)) {
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || entry.internal === true) continue
        if (entry.family !== 'IPv4' && entry.family !== 4) continue
        const address = typeof entry.address === 'string' ? entry.address.trim() : ''
        if (!isPrivateLanIPv4(address)) continue
        if (lanAddresses.some((item) => item.address === address)) continue
        const interfaceName = typeof name === 'string' && name.trim() !== '' ? name.trim() : 'unknown'
        lanAddresses.push({ interface: interfaceName, address })
      }
    }
  }

  const interfaceScore = (name) => {
    if (WIFI_INTERFACE_PATTERN.test(name)) return 0
    if (ETHERNET_INTERFACE_PATTERN.test(name)) return 1
    return 2
  }
  lanAddresses.sort(
    (left, right) =>
      interfaceScore(left.interface) - interfaceScore(right.interface)
      || left.interface.localeCompare(right.interface),
  )

  const listenHost = typeof host === 'string' && host.trim() !== '' ? host.trim() : DEFAULT_HOST
  const listenPort = Number.isInteger(port) && port > 0 && port <= 65_535 ? port : DEFAULT_PORT
  const wildcard =
    listenHost === '0.0.0.0'
    || listenHost === '::'
    || listenHost === '[::]'
    || listenHost === '0:0:0:0:0:0:0:0'
  const listenMode = wildcard
    ? 'all'
    : lanAddresses.some((item) => item.address === listenHost)
      ? 'lan'
      : 'loopback'
  const primaryLanAddress = lanAddresses[0]?.address ?? null
  const lanOrigin = primaryLanAddress ? `http://${primaryLanAddress}:${listenPort}` : null

  return {
    listenHost,
    port: listenPort,
    listenMode,
    lanListenEnabled: listenMode !== 'loopback',
    lanAddresses,
    primaryLanAddress,
    baseUrls: {
      openai: lanOrigin ? `${lanOrigin}/openai/v1` : null,
      anthropic: lanOrigin ? `${lanOrigin}/anthropic` : null,
      gemini: lanOrigin ? `${lanOrigin}/google` : null,
    },
  }
}

const HTML_CONTENT_TYPE = 'text/html; charset=utf-8'
const HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
  + "img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"

const HTML_SECURITY_HEADERS = {
  'content-type': HTML_CONTENT_TYPE,
  'content-security-policy': HTML_CSP,
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
}

const MESSAGES = {
  adminForbidden: 'Admin access is restricted to loopback requests, or private LAN requests when OPENCODE_ADMIN_ALLOW_LAN is enabled',
  csrfRequired: 'Admin mutations require the X-Requested-With: opencode-go-proxy header',
  jsonRequired: 'Admin mutations require Content-Type: application/json',
  originMismatch: 'The Origin header does not match the request Host',
  notFound: 'Admin endpoint not found',
  methodNotAllowed: 'Method not allowed for this admin endpoint',
  invalidJson: 'Request body is not valid JSON',
  invalidRequestBody: 'Request body must be a JSON object',
  requestTooLarge: 'Request body exceeds the maximum allowed size',
  internalError: 'Internal admin error',
  refreshFailed: 'Model catalog refresh failed',
  htmlUnavailable: 'Dashboard HTML is not available',
  envBaseUrl: 'The upstream base URL is set by OPENCODE_UPSTREAM and cannot be changed here',
  envApiKey: 'The upstream API key is set by OPENCODE_API_KEY and cannot be changed here',
  invalidBaseUrl: 'baseUrl must be an absolute http(s) URL',
  invalidApiKey: 'apiKey must contain visible ASCII characters only',
  invalidClearApiKey: 'clearApiKey must be a boolean',
  conflictingApiKey: 'Specify either apiKey or clearApiKey, not both',
  invalidMode: 'mode must be "normal" or "free"',
  keyRegenerationFailed: 'Unable to regenerate the virtual key',
  invalidNormalEnabled:
    'normalEnabled is required and must be an array of non-empty catalog chat model IDs',
  duplicateNormalModel: 'normalEnabled must not contain duplicate model IDs',
  unknownNormalModel: 'normalEnabled contains a model ID that is not a current catalog chat model',
  invalidNormalDefault: 'normalDefault is required and must be null or a model ID',
  normalDefaultNotEnabled: 'normalDefault must be null or included in normalEnabled',
  invalidFreeModels:
    'freeModels is required and must be an array of { id, enabled } entries with non-empty IDs and boolean enabled flags',
  duplicateFreeModel: 'freeModels must not contain duplicate model IDs',
  unknownFreeModel:
    'freeModels contains a model ID that is not a current catalog chat model',
  freeModelNotFree: 'freeModels contains a model that is not a free chat model',
  freeModelMissing: 'freeModels must include every current free chat model exactly once',
  invalidCooldown: 'cooldownSeconds is required and must be an integer between 1 and 86400',
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function adminError(code, message) {
  return { error: { type: 'admin_error', code, message } }
}

/**
 * Read the current clock value as a valid Date, falling back to the system
 * clock when an injected `now` throws or returns an unusable value.
 */
function readClock(now) {
  try {
    const value = now()
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value
    if (typeof value === 'number' && Number.isFinite(value)) {
      const date = new Date(value)
      if (!Number.isNaN(date.getTime())) return date
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const date = new Date(value)
      if (!Number.isNaN(date.getTime())) return date
    }
  } catch {
    // Fall through to the system clock.
  }
  return new Date()
}

/**
 * Write one JSON response with `cache-control: no-store`. Once headers have
 * been sent (for example by a destroyed socket) this is a no-op.
 */
export function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end()
      } catch {}
    }
    return
  }
  const body = JSON.stringify(payload)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    ...extraHeaders,
  }
  res.writeHead(status, headers)
  res.end(body)
}

function sendError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, adminError(code, message), extraHeaders)
}

/** Discard an unread request body so keep-alive connections stay usable. */
function drainRequest(req) {
  try {
    req.resume()
  } catch {
    // Draining is best-effort.
  }
}

/**
 * Consume (and discard) a request body up to `maxBytes`. Resolves `true` once
 * the body has been fully consumed or the client went away, and `false` when
 * more than `maxBytes` arrived (the caller must then close the connection).
 */
function drainRequestBody(req, maxBytes = ADMIN_MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    if (req.readableEnded || req.destroyed) {
      resolve(true)
      return
    }
    let size = 0
    let settled = false
    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('aborted', onGone)
      req.off('error', onGone)
      req.off('close', onGone)
    }
    const finish = (ok) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(ok)
    }
    const onData = (chunk) => {
      size += chunk.length
      if (size > maxBytes) finish(false)
    }
    const onEnd = () => finish(true)
    const onGone = () => finish(true)
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('aborted', onGone)
    req.on('error', onGone)
    req.on('close', onGone)
  })
}

/**
 * Reject a request before its body was consumed. The connection is closed
 * (`connection: close`) so an unread request body can never corrupt a
 * keep-alive connection.
 */
function rejectRequest(req, res, status, code, message, extraHeaders = {}) {
  drainRequest(req)
  sendError(res, status, code, message, { connection: 'close', ...extraHeaders })
}

/**
 * Buffer and parse a JSON request body up to `maxBytes`. Resolves with
 * `{ ok: true, value }` only for a JSON object; otherwise
 * `{ ok: false, reason }` where `reason` is `'too_large'`, `'invalid_json'`,
 * `'invalid_body'`, `'aborted'`, or `'error'`.
 */
export function readJsonBody(req, { maxBytes = ADMIN_MAX_BODY_BYTES } = {}) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false
    const limit =
      typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0
        ? maxBytes
        : ADMIN_MAX_BODY_BYTES

    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('aborted', onAborted)
      req.off('error', onError)
      req.off('close', onClose)
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const onData = (chunk) => {
      size += chunk.length
      if (size > limit) {
        finish({ ok: false, reason: 'too_large' })
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      let text = Buffer.concat(chunks, size).toString('utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      let value
      try {
        value = JSON.parse(text)
      } catch {
        finish({ ok: false, reason: 'invalid_json' })
        return
      }
      if (!isPlainObject(value)) {
        finish({ ok: false, reason: 'invalid_body' })
        return
      }
      finish({ ok: true, value })
    }
    const onAborted = () => finish({ ok: false, reason: 'aborted' })
    const onError = () => finish({ ok: false, reason: 'error' })
    const onClose = () => {
      if (!req.readableEnded) finish({ ok: false, reason: 'aborted' })
    }

    if (req.destroyed) {
      finish({ ok: false, reason: 'aborted' })
      return
    }
    if (req.readableEnded) {
      onEnd()
      return
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('aborted', onAborted)
    req.on('error', onError)
    req.on('close', onClose)
  })
}

/**
 * Parse an object body and respond with the appropriate 4xx error when parsing
 * fails. Returns `null` when a response was already sent or the client
 * disconnected.
 */
async function readBodyOrRespond(req, res) {
  const result = await readJsonBody(req, { maxBytes: ADMIN_MAX_BODY_BYTES })
  if (result.ok) return result.value
  if (result.reason === 'aborted' || result.reason === 'error') return null
  if (result.reason === 'too_large') {
    // The body was only partially consumed; close the connection after the
    // 413 so leftover bytes cannot be mistaken for a new request.
    rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
    return null
  }
  if (result.reason === 'invalid_json') {
    sendError(res, 400, 'invalid_json', MESSAGES.invalidJson)
    return null
  }
  sendError(res, 400, 'invalid_request_body', MESSAGES.invalidRequestBody)
  return null
}

function guardMessage(code) {
  switch (code) {
    case 'admin_forbidden':
      return MESSAGES.adminForbidden
    case 'admin_csrf_required':
      return MESSAGES.csrfRequired
    case 'admin_json_required':
      return MESSAGES.jsonRequired
    case 'admin_origin_mismatch':
      return MESSAGES.originMismatch
    default:
      return 'Admin request rejected'
  }
}

function invalid(code, message) {
  return { ok: false, code, message }
}

/**
 * Validate a `PUT /admin/api/models` body against the current catalog.
 *
 * - `normalEnabled` must be a unique subset of current catalog chat IDs; an
 *   empty list is valid.
 * - `normalDefault` must be null or one of `normalEnabled`.
 * - `freeModels` must contain every current free chat model exactly once, with
 *   boolean `enabled`; missing, unknown, duplicate, and non-free IDs are
 *   rejected so an omission can never be silently re-appended as enabled on
 *   the next refresh.
 * - `cooldownSeconds` must be an integer in 1..86400.
 *
 * Catalog free chat models are derived from `isFreeChatModel`; the order of
 * both lists is preserved as submitted.
 */
function validateModelsBody(body, catalogModels) {
  const chatIds = new Set()
  const freeIds = new Set()
  const freeOrder = []
  for (const model of Array.isArray(catalogModels) ? catalogModels : []) {
    if (!isPlainObject(model)) continue
    const id = typeof model.id === 'string' ? model.id : ''
    if (id === '' || model.type !== 'chat') continue
    chatIds.add(id)
    if (isFreeChatModel(model) && !freeIds.has(id)) {
      freeIds.add(id)
      freeOrder.push(id)
    }
  }

  if (!hasOwn(body, 'normalEnabled') || !Array.isArray(body.normalEnabled)) {
    return invalid('invalid_normal_enabled', MESSAGES.invalidNormalEnabled)
  }
  const normalEnabled = []
  const normalSeen = new Set()
  for (const rawId of body.normalEnabled) {
    if (typeof rawId !== 'string' || rawId === '') {
      return invalid('invalid_normal_enabled', MESSAGES.invalidNormalEnabled)
    }
    if (normalSeen.has(rawId)) {
      return invalid('duplicate_model_id', MESSAGES.duplicateNormalModel)
    }
    if (!chatIds.has(rawId)) {
      return invalid('unknown_normal_model', MESSAGES.unknownNormalModel)
    }
    normalSeen.add(rawId)
    normalEnabled.push(rawId)
  }

  if (!hasOwn(body, 'normalDefault')) {
    return invalid('invalid_normal_default', MESSAGES.invalidNormalDefault)
  }
  let normalDefault = null
  if (body.normalDefault !== null) {
    if (typeof body.normalDefault !== 'string' || body.normalDefault === '') {
      return invalid('invalid_normal_default', MESSAGES.invalidNormalDefault)
    }
    if (!normalSeen.has(body.normalDefault)) {
      return invalid('normal_default_not_enabled', MESSAGES.normalDefaultNotEnabled)
    }
    normalDefault = body.normalDefault
  }

  if (!hasOwn(body, 'freeModels') || !Array.isArray(body.freeModels)) {
    return invalid('invalid_free_models', MESSAGES.invalidFreeModels)
  }
  const freeModels = []
  const freeSeen = new Set()
  for (const entry of body.freeModels) {
    if (!isPlainObject(entry)) {
      return invalid('invalid_free_models', MESSAGES.invalidFreeModels)
    }
    if (typeof entry.id !== 'string' || entry.id === '') {
      return invalid('invalid_free_models', MESSAGES.invalidFreeModels)
    }
    if (typeof entry.enabled !== 'boolean') {
      return invalid('invalid_free_models', MESSAGES.invalidFreeModels)
    }
    if (freeSeen.has(entry.id)) {
      return invalid('duplicate_model_id', MESSAGES.duplicateFreeModel)
    }
    if (!chatIds.has(entry.id)) {
      return invalid('unknown_free_model', MESSAGES.unknownFreeModel)
    }
    if (!freeIds.has(entry.id)) {
      return invalid('free_model_not_free', MESSAGES.freeModelNotFree)
    }
    freeSeen.add(entry.id)
    freeModels.push({ id: entry.id, enabled: entry.enabled })
  }
  for (const id of freeOrder) {
    if (!freeSeen.has(id)) {
      return invalid('free_model_missing', MESSAGES.freeModelMissing)
    }
  }

  const cooldownSeconds = body.cooldownSeconds
  if (
    typeof cooldownSeconds !== 'number'
    || !Number.isFinite(cooldownSeconds)
    || !Number.isInteger(cooldownSeconds)
    || cooldownSeconds < 1
    || cooldownSeconds > MAX_COOLDOWN_SECONDS
  ) {
    return invalid('invalid_cooldown', MESSAGES.invalidCooldown)
  }

  return {
    ok: true,
    value: { normalDefault, normalEnabled, freeModels, cooldownSeconds },
  }
}

/**
 * Create the admin API for one gateway.
 *
 * @param {object} options
 * @param {object} options.runtime Runtime config from `loadRuntimeConfig`.
 * @param {object} options.configStore Persistent config store.
 * @param {object} options.catalog Model catalog service.
 * @param {object} options.callLog Call log (`record`, `list`, `summary`, `count`).
 * @param {object} options.freePool Free-model cooldown/failover pool.
 * @param {string | null} options.adminHtmlPath Dashboard HTML file path.
 * @param {() => { startedAt: string, activeRequests: number, uptimeSeconds: number, activeCalls?: object[] }} [options.getRuntimeInfo]
 *   Live runtime information merged into state.
 * @param {typeof fetch} [options.fetchImpl] Fetch implementation used for the
 *   read-only Go quota endpoint.
 * @param {() => Date} [options.now] Clock used for the stats summary reference.
 * @returns {{ handle(req: object, res: object, url: URL): Promise<boolean> }}
 *   `handle` returns `false` only for non-admin paths; every `/admin` or
 *   `/admin/*` request is fully handled (including 401/403/404/405/500).
 */
export function createAdminApi({
  runtime,
  configStore,
  catalog,
  callLog,
  freePool,
  freeModelNoticeStore = null,
  adminHtmlPath,
  getRuntimeInfo = () => ({ startedAt: null, activeRequests: 0, uptimeSeconds: 0, activeCalls: [] }),
  fetchImpl = fetch,
  now = () => new Date(),
  goUsagePollIntervalMs = GO_USAGE_POLL_INTERVAL_MS,
} = {}) {
  const allowLanAdmin = runtime?.adminAllowLan === true
  const goUsagePollMs =
    typeof goUsagePollIntervalMs === 'number'
    && Number.isFinite(goUsagePollIntervalMs)
    && goUsagePollIntervalMs > 0
      ? Math.max(1, Math.floor(goUsagePollIntervalMs))
      : GO_USAGE_POLL_INTERVAL_MS
  let goUsageCache = null
  let goUsageInFlight = null
  let goUsageBackgroundTimer = null
  let goUsageClosed = false
  let goUsageGeneration = 0

  function readActiveCalls(value) {
    if (!Array.isArray(value)) return []
    const result = []
    for (const entry of value) {
      if (!isPlainObject(entry)) continue
      const finiteNonNegative = (input) =>
        typeof input === 'number' && Number.isFinite(input) && input >= 0 ? input : null
      const nonEmptyString = (input) => (typeof input === 'string' && input !== '' ? input : null)
      result.push({
        id: nonEmptyString(entry.id),
        startedAt: nonEmptyString(entry.startedAt),
        elapsedMs: finiteNonNegative(entry.elapsedMs) ?? 0,
        mode: nonEmptyString(entry.mode),
        keySource: nonEmptyString(entry.keySource),
        protocol: nonEmptyString(entry.protocol),
        requestedModel: nonEmptyString(entry.requestedModel),
        actualModel: nonEmptyString(entry.actualModel),
        stream: entry.stream === true,
        phase: entry.phase === 'streaming' ? 'streaming' : 'waiting',
        outputTokens: finiteNonNegative(entry.outputTokens) ?? 0,
        estimated: entry.estimated === true,
        outputChars: finiteNonNegative(entry.outputChars) ?? 0,
        tokensPerSecond: finiteNonNegative(entry.tokensPerSecond),
      })
    }
    return result
  }

  function readRuntimeInfo() {
    try {
      const info = getRuntimeInfo()
      if (isPlainObject(info)) {
        return {
          startedAt: typeof info.startedAt === 'string' ? info.startedAt : null,
          uptimeSeconds:
            typeof info.uptimeSeconds === 'number'
            && Number.isFinite(info.uptimeSeconds)
            && info.uptimeSeconds >= 0
              ? info.uptimeSeconds
              : 0,
          activeRequests:
            typeof info.activeRequests === 'number'
            && Number.isFinite(info.activeRequests)
            && info.activeRequests >= 0
              ? info.activeRequests
              : 0,
          activeCalls: readActiveCalls(info.activeCalls),
        }
      }
    } catch {
      // A broken runtime-info getter must not take the admin API down.
    }
    return { startedAt: null, uptimeSeconds: 0, activeRequests: 0, activeCalls: [] }
  }

  function normalizeUsageWindow(value) {
    if (!isPlainObject(value)) return null
    const percent =
      typeof value.percent === 'number' && Number.isFinite(value.percent) && value.percent >= 0
        ? value.percent
        : null
    const status = typeof value.status === 'string' && value.status !== '' ? value.status : null
    const resetsAt = typeof value.resetsAt === 'string' && value.resetsAt !== '' ? value.resetsAt : null
    if (percent === null && status === null && resetsAt === null) return null
    return { status, percent, resetsAt }
  }

  function normalizeGoUsage(payload) {
    const usage = isPlainObject(payload) && isPlainObject(payload.usage) ? payload.usage : null
    if (usage === null) return null
    const normalized = {
      rolling: normalizeUsageWindow(usage.rolling),
      weekly: normalizeUsageWindow(usage.weekly),
      monthly: normalizeUsageWindow(usage.monthly),
    }
    if (normalized.rolling === null && normalized.weekly === null && normalized.monthly === null) return null
    return normalized
  }

  function goUsageUnavailable(fetchedAt) {
    return { usage: null, forecast: null, fetchedAt, error: GO_USAGE_UNAVAILABLE }
  }

  async function fetchGoUsageFromUpstream(fetchedAtMs, fetchedAt) {
    const upstream = resolveUpstreamSettings(runtime, configStore.get())
    if (
      typeof upstream.baseUrl !== 'string'
      || upstream.baseUrl === ''
      || typeof upstream.apiKey !== 'string'
      || upstream.apiKey === ''
    ) {
      return goUsageUnavailable(fetchedAt)
    }
    let url
    try {
      const base = upstream.baseUrl.endsWith('/') ? upstream.baseUrl : `${upstream.baseUrl}/`
      url = new URL('v1/usage', base)
    } catch {
      return goUsageUnavailable(fetchedAt)
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      try {
        controller.abort()
      } catch {}
    }, GO_USAGE_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const response = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          authorization: `Bearer ${upstream.apiKey}`,
          accept: 'application/json',
        },
        signal: controller.signal,
      })
      if (!response || response.ok !== true) {
        return goUsageUnavailable(fetchedAt)
      }
      const payload = await response.json()
      const usage = normalizeGoUsage(payload)
      if (usage === null) return goUsageUnavailable(fetchedAt)
      let forecast = null
      const monthly = usage.monthly
      if (monthly && typeof monthly.percent === 'number' && typeof monthly.resetsAt === 'string') {
        const historyPath =
          typeof runtime?.dataDir === 'string' && runtime.dataDir !== ''
            ? path.join(runtime.dataDir, GO_USAGE_HISTORY_FILE)
            : null
        const samples = historyPath !== null
          ? recordMonthlyUsageSample(historyPath, {
              atMs: fetchedAtMs,
              percent: monthly.percent,
              resetsAt: monthly.resetsAt,
              minIntervalMs: goUsagePollMs,
            })
          : [{ at: fetchedAt, percent: monthly.percent }]
        forecast = buildMonthlyForecast({
          nowMs: fetchedAtMs,
          usedPercent: monthly.percent,
          resetsAt: monthly.resetsAt,
          samples,
        })
      }
      return { usage, forecast, fetchedAt, error: null }
    } catch {
      return goUsageUnavailable(fetchedAt)
    } finally {
      clearTimeout(timer)
    }
  }

  function clearGoUsageTimer() {
    if (goUsageBackgroundTimer !== null) {
      clearTimeout(goUsageBackgroundTimer)
      goUsageBackgroundTimer = null
    }
  }

  function scheduleNextGoUsageSample() {
    if (goUsageClosed) return
    clearGoUsageTimer()
    const nowMs = readClock(now).getTime()
    const baseMs =
      goUsageCache !== null && Number.isFinite(goUsageCache.attemptMs)
        ? goUsageCache.attemptMs
        : nowMs
    const delayMs = Math.max(1, baseMs + goUsagePollMs - nowMs)
    goUsageBackgroundTimer = setTimeout(() => {
      goUsageBackgroundTimer = null
      runGoUsageSample().catch(() => {})
    }, delayMs)
    if (typeof goUsageBackgroundTimer.unref === 'function') goUsageBackgroundTimer.unref()
  }

  async function runGoUsageSample() {
    if (goUsageClosed) return
    try {
      await fetchGoUsage()
    } catch {
      // fetchGoUsage caches unavailable results; keep the hourly sampler alive
      // if anything unexpected still rejects.
    }
    if (!goUsageClosed) scheduleNextGoUsageSample()
  }

  function startGoUsageRefresh() {
    if (goUsageInFlight !== null) return goUsageInFlight
    const fetchedAtMs = readClock(now).getTime()
    const fetchedAt = new Date(fetchedAtMs).toISOString()
    const generation = goUsageGeneration
    goUsageInFlight = (async () => {
      let result
      try {
        result = await fetchGoUsageFromUpstream(fetchedAtMs, fetchedAt)
      } catch {
        result = goUsageUnavailable(fetchedAt)
      }
      goUsageCache =
        generation === goUsageGeneration
          ? { attemptMs: fetchedAtMs, result }
          : null
      scheduleNextGoUsageSample()
      return result
    })().finally(() => {
      goUsageInFlight = null
    })
    return goUsageInFlight
  }

  /**
   * Return the cached quota result; only the background sampler (or the first
   * request after the cache is a full poll interval old) reaches upstream.
   * Upstream `/v1/usage` therefore receives at most one request per interval,
   * including error results, which are cached until the next interval.
   */
  async function fetchGoUsage() {
    const nowMs = readClock(now).getTime()
    if (goUsageCache !== null) {
      const ageMs = nowMs - goUsageCache.attemptMs
      if (ageMs < goUsagePollMs) return goUsageCache.result
    }
    return startGoUsageRefresh()
  }

  /**
   * Assemble the full dashboard state from the live services. Nothing here
   * exposes the upstream key: only its mask and source are returned.
   */
  function buildState() {
    const config = configStore.get()
    const upstream = resolveUpstreamSettings(runtime, config)
    const catalogSnapshot = catalog.snapshot() ?? {}
    const catalogModels = Array.isArray(catalogSnapshot.models) ? catalogSnapshot.models : []

    const namesById = new Map()
    for (const model of catalogModels) {
      if (!isPlainObject(model)) continue
      if (
        typeof model.id === 'string'
        && model.id !== ''
        && typeof model.name === 'string'
        && model.name !== ''
      ) {
        namesById.set(model.id, model.name)
      }
    }

    const modelsConfig = isPlainObject(config?.models) ? config.models : {}
    const freeModels = Array.isArray(modelsConfig.freeModels) ? modelsConfig.freeModels : []
    let newFreeModels = []
    try {
      const noticeSnapshot = freeModelNoticeStore?.snapshot?.()
      if (Array.isArray(noticeSnapshot?.pending)) newFreeModels = [...noticeSnapshot.pending]
    } catch {
      newFreeModels = []
    }
    const freeQueue = freePool.snapshot(freeModels).map((entry, index) => ({
      id: entry.id,
      name: namesById.get(entry.id) ?? entry.id,
      rank: index + 1,
      enabled: entry.enabled === true,
      status: entry.status,
      cooldownUntil: entry.cooldownUntil ?? null,
      remainingSeconds:
        typeof entry.remainingSeconds === 'number' && Number.isFinite(entry.remainingSeconds)
          ? entry.remainingSeconds
          : 0,
      lastError: entry.lastError ?? null,
      lastSuccessAt: entry.lastSuccessAt ?? null,
      unavailableReason:
        entry.unavailableReason === 'region' || entry.unavailableReason === 'training'
          ? entry.unavailableReason
          : null,
      unavailableAt:
        typeof entry.unavailableAt === 'string' && entry.unavailableAt !== ''
          ? entry.unavailableAt
          : null,
    }))

    const policy = isPlainObject(config?.freePolicy) ? config.freePolicy : {}
    const cooldownSeconds =
      typeof policy.cooldownSeconds === 'number'
      && Number.isFinite(policy.cooldownSeconds)
      && policy.cooldownSeconds > 0
        ? policy.cooldownSeconds
        : DEFAULT_COOLDOWN_SECONDS

    return {
      runtime: readRuntimeInfo(),
      network: describeNetworkAccess({ host: runtime?.host, port: runtime?.port }),
      upstream: {
        baseUrl: upstream.baseUrl,
        baseUrlSource: upstream.baseUrlSource,
        apiKeyMasked: maskSecret(upstream.apiKey),
        apiKeySource: upstream.apiKeySource,
      },
      keys: {
        normal: typeof config?.keys?.normal === 'string' ? config.keys.normal : '',
        free: typeof config?.keys?.free === 'string' ? config.keys.free : '',
      },
      models: {
        catalog: catalogModels,
        catalogFetchedAt: catalogSnapshot.fetchedAt ?? null,
        catalogError: catalogSnapshot.error ?? null,
        newFreeModels,
        normalDefault:
          typeof modelsConfig.normalDefault === 'string' && modelsConfig.normalDefault !== ''
            ? modelsConfig.normalDefault
            : null,
        normalEnabled: Array.isArray(modelsConfig.normalEnabled)
          ? modelsConfig.normalEnabled.filter((id) => typeof id === 'string' && id !== '')
          : [],
        freeModels: freeModels
          .filter(
            (entry) =>
              isPlainObject(entry) && typeof entry.id === 'string' && entry.id !== '',
          )
          .map((entry) => ({ id: entry.id, enabled: entry.enabled !== false })),
      },
      freeQueue,
      policy: { cooldownSeconds },
      stats: callLog.summary(readClock(now)),
      tokenUsage:
        typeof callLog.usageTotals === 'function'
          ? callLog.usageTotals()
          : {
              free: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              paid: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
              byModel: [],
            },
      recentCalls: callLog.list({ limit: RECENT_CALLS_LIMIT }).calls,
    }
  }

  async function handleHtml({ req, res }) {
    if (!(await drainRequestBody(req))) {
      rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
      return
    }
    let html
    try {
      if (typeof adminHtmlPath !== 'string' || adminHtmlPath === '') {
        throw new Error('missing admin HTML path')
      }
      html = readFileSync(adminHtmlPath)
    } catch {
      sendError(res, 500, 'admin_html_unavailable', MESSAGES.htmlUnavailable)
      return
    }
    if (res.headersSent || res.writableEnded || res.destroyed) return
    res.writeHead(200, {
      ...HTML_SECURITY_HEADERS,
      'content-length': String(html.length),
    })
    res.end(html)
  }

  async function handleState({ req, res }) {
    if (!(await drainRequestBody(req))) {
      rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
      return
    }
    sendJson(res, 200, buildState())
  }

  async function handleGoUsage({ req, res }) {
    if (!(await drainRequestBody(req))) {
      rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
      return
    }
    sendJson(res, 200, await fetchGoUsage())
  }

  async function handleCalls({ req, res, searchParams }) {
    if (!(await drainRequestBody(req))) {
      rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
      return
    }
    const options = {}
    const mode = searchParams.get('mode')
    if (mode !== null) options.mode = mode
    const status = searchParams.get('status')
    if (status !== null) options.status = status
    const q = searchParams.get('q')
    if (q !== null) options.q = q
    const limit = searchParams.get('limit')
    if (limit !== null) options.limit = limit
    const offset = searchParams.get('offset')
    if (offset !== null) options.offset = offset
    const { calls, total } = callLog.list(options)
    sendJson(res, 200, { calls, total })
  }

  async function handlePutUpstream({ req, res }) {
    const body = await readBodyOrRespond(req, res)
    if (body === null) return

    const upstream = resolveUpstreamSettings(runtime, configStore.get())
    const hasBaseUrl =
      hasOwn(body, 'baseUrl') && body.baseUrl !== undefined && body.baseUrl !== null
    const rawApiKey = body.apiKey
    // A blank apiKey means "leave the saved key alone"; clearing is explicit
    // through clearApiKey so saving other fields cannot wipe the key.
    const hasApiKey =
      rawApiKey !== undefined
      && rawApiKey !== null
      && !(typeof rawApiKey === 'string' && rawApiKey.trim() === '')
    if (hasOwn(body, 'clearApiKey') && typeof body.clearApiKey !== 'boolean') {
      sendError(res, 400, 'invalid_request_body', MESSAGES.invalidClearApiKey)
      return
    }
    const wantsClear = body.clearApiKey === true

    if (hasBaseUrl && upstream.baseUrlSource === 'env') {
      sendError(res, 400, 'env_override_active', MESSAGES.envBaseUrl)
      return
    }
    if ((hasApiKey || wantsClear) && upstream.apiKeySource === 'env') {
      sendError(res, 400, 'env_override_active', MESSAGES.envApiKey)
      return
    }
    if (wantsClear && hasApiKey) {
      sendError(res, 400, 'invalid_request_body', MESSAGES.conflictingApiKey)
      return
    }

    let nextBaseUrl = null
    if (hasBaseUrl) {
      try {
        nextBaseUrl = normalizeUpstreamBaseUrl(body.baseUrl)
      } catch {
        sendError(res, 400, 'invalid_base_url', MESSAGES.invalidBaseUrl)
        return
      }
    }
    let nextApiKey = null
    if (hasApiKey) {
      try {
        nextApiKey = validateApiKey(rawApiKey)
      } catch {
        sendError(res, 400, 'invalid_api_key', MESSAGES.invalidApiKey)
        return
      }
      if (nextApiKey === null) {
        sendError(res, 400, 'invalid_api_key', MESSAGES.invalidApiKey)
        return
      }
    }

    configStore.update((draft) => {
      if (nextBaseUrl !== null) draft.upstream.baseUrl = nextBaseUrl
      if (wantsClear) draft.upstream.apiKey = ''
      else if (nextApiKey !== null) draft.upstream.apiKey = nextApiKey
    })
    // The next quota poll should use the saved upstream settings immediately
    // instead of serving a cached result or error from the previous endpoint.
    goUsageGeneration += 1
    goUsageCache = null
    sendJson(res, 200, { ok: true, state: buildState() })
  }

  async function handleUpstreamTest({ req, res }) {
    if (!(await drainRequestBody(req))) {
      rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
      return
    }
    const upstream = resolveUpstreamSettings(runtime, configStore.get())
    const probe = await catalog.probe({ baseUrl: upstream.baseUrl, apiKey: upstream.apiKey })
    const test = {
      reachable: probe?.reachable === true,
      status:
        typeof probe?.status === 'number' && Number.isFinite(probe.status)
          ? probe.status
          : null,
      latencyMs:
        typeof probe?.latencyMs === 'number'
        && Number.isFinite(probe.latencyMs)
        && probe.latencyMs >= 0
          ? probe.latencyMs
          : 0,
      modelCount:
        typeof probe?.modelCount === 'number'
        && Number.isFinite(probe.modelCount)
        && probe.modelCount >= 0
          ? probe.modelCount
          : 0,
      // Catalog probe messages are fixed sanitized strings from the models
      // service; upstream bodies, URLs, and keys are never included.
      message: typeof probe?.message === 'string' ? probe.message : null,
    }
    sendJson(res, 200, { ok: true, state: buildState(), test })
  }

  async function handlePutModels({ req, res }) {
    const body = await readBodyOrRespond(req, res)
    if (body === null) return
    const catalogSnapshot = catalog.snapshot() ?? {}
    const validation = validateModelsBody(body, catalogSnapshot.models)
    if (!validation.ok) {
      sendError(res, 400, validation.code, validation.message)
      return
    }
    const { normalDefault, normalEnabled, freeModels, cooldownSeconds } = validation.value
    configStore.update((draft) => {
      draft.models.normalDefault = normalDefault
      draft.models.normalEnabled = normalEnabled
      draft.models.freeModels = freeModels
      draft.freePolicy.cooldownSeconds = cooldownSeconds
    })
    sendJson(res, 200, { ok: true, state: buildState() })
  }

  async function handleRefreshModels({ req, res }) {
    if (!(await drainRequestBody(req))) {
      rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
      return
    }
    try {
      await refreshCatalogForConfig({
        runtime,
        configStore,
        catalog,
        noticeStore: freeModelNoticeStore,
      })
    } catch {
      // Catalog fetch failures are reported on the snapshot (catalogError) and
      // return 200; only a config-store rejection reaches this branch.
      sendError(res, 500, 'refresh_failed', MESSAGES.refreshFailed)
      return
    }
    sendJson(res, 200, { ok: true, state: buildState() })
  }

  async function handleAckNewFreeModels({ req, res }) {
    if (!(await drainRequestBody(req))) {
      rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
      return
    }
    try {
      if (freeModelNoticeStore && typeof freeModelNoticeStore.acknowledge === 'function') {
        freeModelNoticeStore.acknowledge()
      }
    } catch {
      sendError(res, 500, 'notice_ack_failed', '无法更新新免费模型提示，请稍后重试。')
      return
    }
    sendJson(res, 200, { ok: true, state: buildState() })
  }

  async function handleRegenerateKey({ req, res }) {
    const body = await readBodyOrRespond(req, res)
    if (body === null) return
    const mode = body.mode
    if (typeof mode !== 'string' || !ALLOWED_KEY_MODES.has(mode)) {
      sendError(res, 400, 'invalid_mode', MESSAGES.invalidMode)
      return
    }
    try {
      configStore.regenerateKey(mode)
    } catch {
      sendError(res, 500, 'key_regeneration_failed', MESSAGES.keyRegenerationFailed)
      return
    }
    sendJson(res, 200, { ok: true, state: buildState() })
  }

  async function handleResetCooldowns({ req, res }) {
    if (!(await drainRequestBody(req))) {
      rejectRequest(req, res, 413, 'request_too_large', MESSAGES.requestTooLarge)
      return
    }
    freePool.reset()
    sendJson(res, 200, { ok: true, state: buildState() })
  }

  const routes = new Map([
    ['/admin', { methods: ['GET'], mutating: false, handler: handleHtml }],
    ['/admin/', { methods: ['GET'], mutating: false, handler: handleHtml }],
    ['/admin/api/state', { methods: ['GET'], mutating: false, handler: handleState }],
    ['/admin/api/go-usage', { methods: ['GET'], mutating: false, handler: handleGoUsage }],
    ['/admin/api/calls', { methods: ['GET'], mutating: false, handler: handleCalls }],
    ['/admin/api/upstream', { methods: ['PUT'], mutating: true, handler: handlePutUpstream }],
    [
      '/admin/api/upstream/test',
      { methods: ['POST'], mutating: true, handler: handleUpstreamTest },
    ],
    ['/admin/api/models', { methods: ['PUT'], mutating: true, handler: handlePutModels }],
    [
      '/admin/api/models/refresh',
      { methods: ['POST'], mutating: true, handler: handleRefreshModels },
    ],
    [
      '/admin/api/models/new-free-models/ack',
      { methods: ['POST'], mutating: true, handler: handleAckNewFreeModels },
    ],
    [
      '/admin/api/keys/regenerate',
      { methods: ['POST'], mutating: true, handler: handleRegenerateKey },
    ],
    [
      '/admin/api/free/reset-cooldowns',
      { methods: ['POST'], mutating: true, handler: handleResetCooldowns },
    ],
  ])

  /**
   * Handle one request if it is an admin path. Returns `true` when the request
   * was handled and `false` only when the URL is not under `/admin`.
   */
  async function handle(req, res, url) {
    let incoming
    try {
      incoming = url instanceof URL ? url : new URL(String(url ?? '/'), 'http://localhost')
    } catch {
      return false
    }
    const pathname = incoming.pathname
    if (pathname !== '/admin' && !pathname.startsWith('/admin/')) return false

    try {
      // 1. Loopback (or, with OPENCODE_ADMIN_ALLOW_LAN, private LAN) address +
      //    matching Host, always before any admin response (including unknown
      //    paths and HTML).
      const access = checkAdminAccess({
        remoteAddress: req.socket?.remoteAddress,
        headers: req.headers,
        allowLan: allowLanAdmin,
      })
      if (!access.ok) {
        rejectRequest(req, res, access.status, access.code, guardMessage(access.code))
        return true
      }

      // 2. Route + method.
      const route = routes.get(pathname)
      if (route === undefined) {
        rejectRequest(req, res, 404, 'not_found', MESSAGES.notFound)
        return true
      }
      const method = typeof req.method === 'string' ? req.method.toUpperCase() : ''
      if (!route.methods.includes(method)) {
        rejectRequest(req, res, 405, 'method_not_allowed', MESSAGES.methodNotAllowed, {
          allow: route.methods.join(', '),
        })
        return true
      }

      // 3. Mutation guard: CSRF header, JSON content type, Origin vs Host.
      if (route.mutating) {
        const mutation = checkAdminMutation({ headers: req.headers, allowLan: allowLanAdmin })
        if (!mutation.ok) {
          rejectRequest(req, res, mutation.status, mutation.code, guardMessage(mutation.code))
          return true
        }
      }

      // 4. Body parsing/validation and the handler itself.
      await route.handler({ req, res, url: incoming, pathname, searchParams: incoming.searchParams })
      return true
    } catch {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendError(res, 500, 'internal_error', MESSAGES.internalError)
      } else {
        try {
          res.destroy()
        } catch {}
      }
      return true
    }
  }

  function close() {
    goUsageClosed = true
    clearGoUsageTimer()
  }

  scheduleNextGoUsageSample()

  return { handle, close }
}
