/**
 * Best-effort usage extraction for upstream responses.
 *
 * `extractUsage` scans a parsed JSON value (a full response or one SSE event)
 * for token/cost metadata across OpenAI Chat, OpenAI Responses, Anthropic
 * Messages, and Gemini response shapes. It never throws and never mutates the
 * value. Missing fields stay `null`; cost and billing source only ever come
 * from upstream metadata and are never derived from catalog prices.
 *
 * `createUsageTap` wraps a response stream, buffers/parses bytes without
 * mutating the pushed chunks, and returns the merged usage at `end()`. It has
 * no events, performs no I/O, and never throws on parse failure.
 */

const DEFAULT_MAX_JSON_BYTES = 1048576
const DEFAULT_MAX_LINE_BYTES = 262144
const MAX_BILLING_SOURCE_LENGTH = 64

const INPUT_TOKEN_KEYS = ['input_tokens', 'prompt_tokens', 'promptTokenCount']
const OUTPUT_TOKEN_KEYS = ['output_tokens', 'completion_tokens', 'candidatesTokenCount']
const TOTAL_TOKEN_KEYS = ['total_tokens', 'totalTokenCount']

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function normalizeToken(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value === 0
      ? 0
      : value
    : null
}

function normalizeCost(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value === 0
      ? 0
      : value
    : null
}

function normalizeBillingSource(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  return trimmed.length > MAX_BILLING_SOURCE_LENGTH
    ? trimmed.slice(0, MAX_BILLING_SOURCE_LENGTH)
    : trimmed
}

function firstToken(object, keys) {
  for (const key of keys) {
    if (!hasOwn(object, key)) continue
    const token = normalizeToken(object[key])
    if (token !== null) return token
  }
  return null
}

function maxNullable(current, next) {
  if (current === null) return next
  return next > current ? next : current
}

/**
 * Extract usage metadata from a parsed JSON value.
 *
 * Walks plain objects and arrays iteratively (so cycles and deep nesting are
 * safe). Recognized token shapes:
 * - OpenAI Chat: `usage.prompt_tokens` / `completion_tokens` / `total_tokens`
 * - OpenAI Responses: `usage.input_tokens` / `output_tokens` / `total_tokens`
 * - Anthropic: `message.usage` or `usage` with `input_tokens` / `output_tokens`
 * - Gemini: `usageMetadata.promptTokenCount` / `candidatesTokenCount` /
 *   `totalTokenCount`
 * - OpenCode Go: `opencode.tokens` (`input`, `cache_read`, `cache_write_5m`,
 *   `cache_write_1h`) and native cache fields (OpenAI `*_tokens_details.cached_tokens`,
 *   Anthropic `cache_read_input_tokens` / `cache_creation_input_tokens`,
 *   Gemini `cachedContentTokenCount`, DeepSeek `prompt_cache_hit_tokens`).
 *
 * `cost` is read from `usage.cost`, a root-level `cost`, or a `cost` sibling of
 * a usage container. `opencode.billing_source` is read wherever an `opencode`
 * object is encountered. Across multiple usage objects (and across SSE events)
 * tokens keep the maximum seen value while cost and billing source keep the
 * latest non-null value.
 *
 * Cache semantics: `cacheReadTokens` is the cached part of the input, and
 * `cacheWriteTokens` is input written to the prompt cache. `inputTokens` is
 * normalized to total input including cache reads/writes when the source
 * reports them: OpenCode's `opencode.tokens.input` excludes cache, Anthropic's
 * `input_tokens` excludes cache, and OpenAI/Gemini native input counts already
 * include cached tokens. When cache information increases the input total,
 * an upstream `totalTokens` is raised to at least `input + output` so the
 * reported total stays consistent; a missing total is never derived.
 *
 * Returns `null` when no recognized usage field is present; otherwise an
 * object with every field present and `null` for the missing ones.
 */
export function extractUsage(value) {
  const accumulator = {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
    billingSource: null,
    cacheReadTokens: null,
    openCodeInputTokens: null,
    openCodeCacheWrite5m: null,
    openCodeCacheWrite1h: null,
    nativeCacheCreation: null,
    hasAnthropicCache: false,
  }

  const seen = new WeakSet()
  const stack = [{ value, isUsageContainer: false, isRoot: true }]

  while (stack.length > 0) {
    const node = stack.pop()
    const current = node.value
    if (current === null || typeof current !== 'object') continue
    if (!Array.isArray(current) && !isPlainObject(current)) continue
    if (seen.has(current)) continue
    seen.add(current)

    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) {
        const child = current[index]
        if (
          child !== null &&
          typeof child === 'object' &&
          (Array.isArray(child) || isPlainObject(child))
        ) {
          stack.push({ value: child, isUsageContainer: false, isRoot: false })
        }
      }
      continue
    }

    const object = current
    const input = firstToken(object, INPUT_TOKEN_KEYS)
    const output = firstToken(object, OUTPUT_TOKEN_KEYS)
    const total = firstToken(object, TOTAL_TOKEN_KEYS)

    if (input !== null) accumulator.inputTokens = maxNullable(accumulator.inputTokens, input)
    if (output !== null) accumulator.outputTokens = maxNullable(accumulator.outputTokens, output)
    if (total !== null) accumulator.totalTokens = maxNullable(accumulator.totalTokens, total)

    const hasTokens = input !== null || output !== null || total !== null
    const hasUsageChild =
      (hasOwn(object, 'usage') && isPlainObject(object.usage)) ||
      (hasOwn(object, 'usageMetadata') && isPlainObject(object.usageMetadata))
    const acceptsCost =
      node.isRoot || node.isUsageContainer || hasTokens || hasUsageChild
    if (acceptsCost && hasOwn(object, 'cost')) {
      const cost = normalizeCost(object.cost)
      if (cost !== null) accumulator.costUsd = cost
    }

    // Native provider cache fields.
    let nativeCacheRead = null
    let nativeCacheWrite = null
    if (hasOwn(object, 'cache_read_input_tokens')) {
      const value = normalizeToken(object.cache_read_input_tokens)
      if (value !== null) {
        nativeCacheRead = value
        accumulator.hasAnthropicCache = true
      }
    }
    if (hasOwn(object, 'cache_creation_input_tokens')) {
      const value = normalizeToken(object.cache_creation_input_tokens)
      if (value !== null) {
        nativeCacheWrite = value
        accumulator.hasAnthropicCache = true
      }
    }
    if (isPlainObject(object.cache_creation)) {
      const creation = object.cache_creation
      let creationSum = null
      for (const key of ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']) {
        if (!hasOwn(creation, key)) continue
        const value = normalizeToken(creation[key])
        if (value !== null) creationSum = (creationSum ?? 0) + value
      }
      if (creationSum !== null) {
        nativeCacheWrite = nativeCacheWrite === null ? creationSum : Math.max(nativeCacheWrite, creationSum)
        accumulator.hasAnthropicCache = true
      }
    }
    if (nativeCacheRead !== null) {
      accumulator.cacheReadTokens = maxNullable(accumulator.cacheReadTokens, nativeCacheRead)
    }
    if (nativeCacheWrite !== null) {
      accumulator.nativeCacheCreation = maxNullable(
        accumulator.nativeCacheCreation,
        nativeCacheWrite,
      )
    }

    for (const detailKey of ['prompt_tokens_details', 'input_tokens_details']) {
      if (!isPlainObject(object[detailKey])) continue
      const cached = normalizeToken(object[detailKey].cached_tokens)
      if (cached !== null) {
        accumulator.cacheReadTokens = maxNullable(accumulator.cacheReadTokens, cached)
      }
    }
    if (hasOwn(object, 'cachedContentTokenCount')) {
      const cached = normalizeToken(object.cachedContentTokenCount)
      if (cached !== null) {
        accumulator.cacheReadTokens = maxNullable(accumulator.cacheReadTokens, cached)
      }
    }
    if (hasOwn(object, 'prompt_cache_hit_tokens')) {
      const cached = normalizeToken(object.prompt_cache_hit_tokens)
      if (cached !== null) {
        accumulator.cacheReadTokens = maxNullable(accumulator.cacheReadTokens, cached)
      }
    }

    if (hasOwn(object, 'opencode') && isPlainObject(object.opencode)) {
      const opencode = object.opencode
      if (hasOwn(opencode, 'billing_source')) {
        const billingSource = normalizeBillingSource(opencode.billing_source)
        if (billingSource !== null) accumulator.billingSource = billingSource
      }
      if (isPlainObject(opencode.tokens)) {
        const tokens = opencode.tokens
        if (hasOwn(tokens, 'input')) {
          const value = normalizeToken(tokens.input)
          if (value !== null) {
            accumulator.openCodeInputTokens = maxNullable(accumulator.openCodeInputTokens, value)
          }
        }
        if (hasOwn(tokens, 'cache_read')) {
          const value = normalizeToken(tokens.cache_read)
          if (value !== null) {
            accumulator.cacheReadTokens = maxNullable(accumulator.cacheReadTokens, value)
          }
        }
        if (hasOwn(tokens, 'cache_write_5m')) {
          const value = normalizeToken(tokens.cache_write_5m)
          if (value !== null) {
            accumulator.openCodeCacheWrite5m = maxNullable(
              accumulator.openCodeCacheWrite5m,
              value,
            )
          }
        }
        if (hasOwn(tokens, 'cache_write_1h')) {
          const value = normalizeToken(tokens.cache_write_1h)
          if (value !== null) {
            accumulator.openCodeCacheWrite1h = maxNullable(
              accumulator.openCodeCacheWrite1h,
              value,
            )
          }
        }
      }
    }

    const keys = Object.keys(object)
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]
      const child = object[key]
      if (child === null || typeof child !== 'object') continue
      if (Array.isArray(child) || isPlainObject(child)) {
        stack.push({
          value: child,
          isUsageContainer: key === 'usage' || key === 'usageMetadata',
          isRoot: false,
        })
      }
    }
  }

  const openCodeWritePresent =
    accumulator.openCodeCacheWrite5m !== null || accumulator.openCodeCacheWrite1h !== null
  const openCodeWrite = openCodeWritePresent
    ? (accumulator.openCodeCacheWrite5m ?? 0) + (accumulator.openCodeCacheWrite1h ?? 0)
    : null
  let cacheReadTokens = accumulator.cacheReadTokens
  const cacheWriteTokens = maxNullable(openCodeWrite, accumulator.nativeCacheCreation)
  if (cacheReadTokens === null && cacheWriteTokens !== null) cacheReadTokens = 0
  const hasCacheInfo = cacheReadTokens !== null || cacheWriteTokens !== null

  let inputTokens = accumulator.inputTokens
  let totalTokens = accumulator.totalTokens
  if (hasCacheInfo) {
    const cacheRead = cacheReadTokens ?? 0
    const cacheWrite = cacheWriteTokens ?? 0
    let totalInput
    if (accumulator.openCodeInputTokens !== null) {
      totalInput = accumulator.openCodeInputTokens + cacheRead + cacheWrite
    } else if (accumulator.hasAnthropicCache) {
      totalInput = (accumulator.inputTokens ?? 0) + cacheRead + cacheWrite
    } else if (accumulator.inputTokens !== null) {
      // OpenAI/Gemini-style inputs already include cached tokens; only add
      // cache when the reported input is clearly smaller than the cache part.
      totalInput =
        accumulator.inputTokens >= cacheRead + cacheWrite
          ? accumulator.inputTokens
          : accumulator.inputTokens + cacheRead + cacheWrite
    } else {
      totalInput = cacheRead + cacheWrite
    }
    inputTokens = totalInput
    if (totalTokens !== null) {
      totalTokens = Math.max(totalTokens, totalInput + (accumulator.outputTokens ?? 0))
    }
  }

  const hasAny =
    inputTokens !== null ||
    accumulator.outputTokens !== null ||
    totalTokens !== null ||
    accumulator.costUsd !== null ||
    accumulator.billingSource !== null ||
    cacheReadTokens !== null ||
    cacheWriteTokens !== null
  if (!hasAny) return null
  return {
    inputTokens,
    outputTokens: accumulator.outputTokens,
    totalTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd: accumulator.costUsd,
    billingSource: accumulator.billingSource,
  }
}

function mediaTypeOf(contentType) {
  let raw = contentType
  if (Array.isArray(raw)) raw = raw[0]
  if (typeof raw !== 'string') return ''
  const semicolon = raw.indexOf(';')
  return (semicolon === -1 ? raw : raw.slice(0, semicolon)).trim().toLowerCase()
}

function normalizeLimit(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback
}

function toBytes(chunk) {
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8')
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  }
  return null
}

function mergeUsageInto(accumulator, usage) {
  if (usage.inputTokens !== null) {
    accumulator.inputTokens = maxNullable(accumulator.inputTokens, usage.inputTokens)
  }
  if (usage.outputTokens !== null) {
    accumulator.outputTokens = maxNullable(accumulator.outputTokens, usage.outputTokens)
  }
  if (usage.totalTokens !== null) {
    accumulator.totalTokens = maxNullable(accumulator.totalTokens, usage.totalTokens)
  }
  if (usage.cacheReadTokens !== null) {
    accumulator.cacheReadTokens = maxNullable(accumulator.cacheReadTokens, usage.cacheReadTokens)
  }
  if (usage.cacheWriteTokens !== null) {
    accumulator.cacheWriteTokens = maxNullable(accumulator.cacheWriteTokens, usage.cacheWriteTokens)
  }
  if (usage.costUsd !== null) accumulator.costUsd = usage.costUsd
  if (usage.billingSource !== null) accumulator.billingSource = usage.billingSource
}

function usageFromAccumulator(accumulator) {
  const hasAny =
    accumulator.inputTokens !== null ||
    accumulator.outputTokens !== null ||
    accumulator.totalTokens !== null ||
    accumulator.cacheReadTokens !== null ||
    accumulator.cacheWriteTokens !== null ||
    accumulator.costUsd !== null ||
    accumulator.billingSource !== null
  if (!hasAny) return null
  return {
    inputTokens: accumulator.inputTokens,
    outputTokens: accumulator.outputTokens,
    totalTokens: accumulator.totalTokens,
    cacheReadTokens: accumulator.cacheReadTokens,
    cacheWriteTokens: accumulator.cacheWriteTokens,
    costUsd: accumulator.costUsd,
    billingSource: accumulator.billingSource,
  }
}

/**
 * Whether one parsed SSE payload carries a successful terminal event for a
 * supported streaming protocol:
 * - OpenAI Chat Completions: a non-empty `choices[].finish_reason`
 * - OpenAI Responses: `response.completed` / `response.incomplete`
 * - Anthropic Messages: `message_stop`, or non-empty `delta.stop_reason`
 * - Gemini: a non-empty `candidates[].finishReason`, or a prompt block reason
 * Error terminal events (`error`, `response.failed`) are not successful.
 */
function isTerminalSuccessEvent(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  if (parsed.type === 'message_stop') return true
  if (
    parsed.type === 'message_delta'
    && typeof parsed.delta?.stop_reason === 'string'
    && parsed.delta.stop_reason !== ''
  ) {
    return true
  }
  if (parsed.type === 'response.completed' || parsed.type === 'response.incomplete') return true
  if (Array.isArray(parsed.choices)) {
    for (const choice of parsed.choices) {
      if (
        choice !== null
        && typeof choice === 'object'
        && typeof choice.finish_reason === 'string'
        && choice.finish_reason !== ''
      ) {
        return true
      }
    }
  }
  if (Array.isArray(parsed.candidates)) {
    for (const candidate of parsed.candidates) {
      if (
        candidate !== null
        && typeof candidate === 'object'
        && typeof candidate.finishReason === 'string'
        && candidate.finishReason !== ''
      ) {
        return true
      }
    }
  }
  if (
    parsed.promptFeedback !== null
    && typeof parsed.promptFeedback === 'object'
    && typeof parsed.promptFeedback.blockReason === 'string'
    && parsed.promptFeedback.blockReason !== ''
  ) {
    return true
  }
  return false
}

/**
 * Visit incremental output text carried by one streaming SSE event. This is
 * only a best-effort live-speed estimate: it recognizes common delta shapes
 * for OpenAI Chat, OpenAI Responses, Anthropic Messages, and Gemini. Final
 * usage metadata (when present) remains the authoritative token count.
 */
function collectOutputText(parsed, addText) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return

  function addValue(value) {
    if (typeof value === 'string') {
      addText(value)
    } else if (Array.isArray(value)) {
      for (const part of value) {
        if (typeof part === 'string') addText(part)
        else if (part !== null && typeof part === 'object' && typeof part.text === 'string') {
          addText(part.text)
        }
      }
    }
  }

  if (Array.isArray(parsed.choices)) {
    for (const choice of parsed.choices) {
      if (choice === null || typeof choice !== 'object') continue
      const delta = choice.delta
      if (delta === null || typeof delta !== 'object') continue
      addValue(delta.content)
      addValue(delta.reasoning_content)
      addValue(delta.reasoning)
      const hasReasoningText =
        typeof delta.reasoning_content === 'string' || typeof delta.reasoning === 'string'
      if (!hasReasoningText && Array.isArray(delta.reasoning_details)) {
        // Some OpenAI-compatible streams expose reasoning summaries as
        // structured details without reasoning_content; encrypted reasoning
        // entries have no readable text and are skipped.
        for (const detail of delta.reasoning_details) {
          if (detail === null || typeof detail !== 'object') continue
          if (typeof detail.summary === 'string') addText(detail.summary)
          else if (typeof detail.text === 'string') addText(detail.text)
        }
      }
      if (delta.function_call !== null && typeof delta.function_call === 'object') {
        addValue(delta.function_call.arguments)
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          if (call === null || typeof call !== 'object') continue
          if (call.function !== null && typeof call.function === 'object') {
            addValue(call.function.arguments)
          }
        }
      }
    }
  }

  if (
    typeof parsed.type === 'string'
    && parsed.type.endsWith('.delta')
    && typeof parsed.delta === 'string'
  ) {
    addText(parsed.delta)
  }

  if (parsed.type === 'content_block_delta' && parsed.delta !== null && typeof parsed.delta === 'object') {
    addValue(parsed.delta.text)
    addValue(parsed.delta.thinking)
    addValue(parsed.delta.partial_json)
  }

  if (Array.isArray(parsed.candidates)) {
    for (const candidate of parsed.candidates) {
      if (candidate === null || typeof candidate !== 'object') continue
      const parts = candidate.content?.parts
      if (!Array.isArray(parts)) continue
      for (const part of parts) {
        if (part !== null && typeof part === 'object' && typeof part.text === 'string') {
          addText(part.text)
        }
      }
    }
  }
}

/**
 * Create a one-shot usage tap for one upstream response.
 *
 * @param {{ contentType?: string | string[], maxJsonBytes?: number, maxLineBytes?: number }} [options]
 * @returns {{
 *   push(chunk: Buffer | Uint8Array | string): void,
 *   end(): object | null,
 *   terminalSuccess(): boolean,
 *   progress(): { observedOutputTokens: number | null, estimatedOutputTokens: number, outputChars: number },
 * }}
 *
 * - JSON content types (`application/json` or `*+json`): bytes are buffered up
 *   to `maxJsonBytes` and parsed once at `end()`. Exceeding the cap or failing
 *   to parse yields `null`.
 * - `text/event-stream`: SSE events are parsed incrementally (LF, CRLF, or CR
 *   line endings; chunk splits; multi-line `data:`). Malformed events are
 *   ignored; `[DONE]` is accepted as a successful terminal marker. Lines/events
 *   larger than `maxLineBytes` are dropped.
 * - Any other/absent content type is a no-op that returns `null`.
 *
 * `push` never mutates or returns the chunk and performs no I/O or emission.
 * `end()` is idempotent, ignores later pushes, and returns a fresh object.
 * `terminalSuccess()` reports whether a successful terminal SSE event has been
 * observed so far (always `false` for JSON/non-SSE content types).
 * `progress()` reports incremental output for live speed display: the latest
 * usage-derived output token count when observed, plus a best-effort estimate
 * from streamed output deltas (roughly one token per four ASCII characters,
 * one per non-ASCII character). It is never used for call-record accounting.
 */
export function createUsageTap({
  contentType,
  maxJsonBytes = DEFAULT_MAX_JSON_BYTES,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
} = {}) {
  const mediaType = mediaTypeOf(contentType)
  const kind =
    mediaType === 'text/event-stream'
      ? 'sse'
      : mediaType === 'application/json' || mediaType.endsWith('+json')
        ? 'json'
        : 'none'
  const jsonLimit = normalizeLimit(maxJsonBytes, DEFAULT_MAX_JSON_BYTES)
  const lineLimit = normalizeLimit(maxLineBytes, DEFAULT_MAX_LINE_BYTES)

  // JSON state.
  let jsonParts = []
  let jsonBytes = 0
  let jsonOverflow = false

  // SSE state.
  let lineParts = []
  let lineBytes = 0
  let lineOverflow = false
  let pendingCR = false
  let eventLines = []
  let eventBytes = 0
  let eventOverflow = false
  let terminalSuccess = false
  let estimatedTokenUnits = 0
  let outputChars = 0
  const accumulator = {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    costUsd: null,
    billingSource: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
  }

  let ended = false
  let endResult = null

  function pushJson(chunk) {
    if (jsonOverflow) return
    const bytes = toBytes(chunk)
    if (bytes === null || bytes.length === 0) return
    const remaining = jsonLimit - jsonBytes
    if (bytes.length > remaining) {
      if (remaining > 0) {
        jsonParts.push(Buffer.from(bytes.subarray(0, remaining)))
      }
      jsonParts = []
      jsonBytes = 0
      jsonOverflow = true
      return
    }
    jsonParts.push(Buffer.from(bytes))
    jsonBytes += bytes.length
  }

  function endJson() {
    if (jsonOverflow || jsonBytes === 0) return null
    let text
    try {
      text = Buffer.concat(jsonParts, jsonBytes).toString('utf8')
    } catch {
      return null
    } finally {
      jsonParts = []
      jsonBytes = 0
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return null
    }
    try {
      return extractUsage(parsed)
    } catch {
      return null
    }
  }

  function appendLineSegment(bytes, start, end) {
    const length = end - start
    if (length <= 0 || lineOverflow) return
    if (lineBytes + length > lineLimit) {
      lineOverflow = true
      lineParts = []
      lineBytes = 0
      eventOverflow = true
      return
    }
    lineParts.push(Buffer.from(bytes.subarray(start, end)))
    lineBytes += length
  }

  function dispatchEvent() {
    const overflowed = eventOverflow
    const lines = eventLines
    eventLines = []
    eventBytes = 0
    eventOverflow = false
    if (overflowed || lines.length === 0) return
    const payload = lines.join('\n')
    const trimmed = payload.trim()
    if (trimmed === '') return
    if (trimmed === '[DONE]') {
      terminalSuccess = true
      return
    }
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    if (isTerminalSuccessEvent(parsed)) terminalSuccess = true
    try {
      collectOutputText(parsed, (text) => {
        if (typeof text !== 'string' || text === '') return
        for (const char of text) {
          outputChars += 1
          estimatedTokenUnits += char.codePointAt(0) <= 0x7f ? 0.25 : 1
        }
      })
    } catch {
      // Live progress is best-effort and must never affect usage extraction.
    }
    let usage
    try {
      usage = extractUsage(parsed)
    } catch {
      return
    }
    if (usage !== null) mergeUsageInto(accumulator, usage)
  }

  function processLine(line) {
    if (line === '') {
      dispatchEvent()
      return
    }
    if (line.charCodeAt(0) === 0x3a) return // ':' comment line
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    if (field !== 'data') return
    if (eventOverflow) return
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    const valueBytes = Buffer.byteLength(value, 'utf8')
    if (eventBytes + valueBytes > lineLimit) {
      eventOverflow = true
      eventLines = []
      eventBytes = 0
      return
    }
    eventLines.push(value)
    eventBytes += valueBytes
  }

  function finishLine() {
    const wasOverflow = lineOverflow
    let line = ''
    if (!wasOverflow && lineBytes > 0) {
      line = Buffer.concat(lineParts, lineBytes).toString('utf8')
    }
    lineParts = []
    lineBytes = 0
    lineOverflow = false
    if (wasOverflow) return
    processLine(line)
  }

  function pushSse(chunk) {
    const bytes = toBytes(chunk)
    if (bytes === null || bytes.length === 0) return
    let start = 0
    let index = 0
    while (index < bytes.length) {
      const byte = bytes[index]
      if (pendingCR) {
        pendingCR = false
        if (byte === 0x0a) {
          index += 1
          start = index
          continue
        }
      }
      if (byte === 0x0d || byte === 0x0a) {
        appendLineSegment(bytes, start, index)
        finishLine()
        if (byte === 0x0d) pendingCR = true
        index += 1
        start = index
        continue
      }
      index += 1
    }
    appendLineSegment(bytes, start, bytes.length)
  }

  function endSse() {
    if (lineBytes > 0 || lineParts.length > 0 || lineOverflow) finishLine()
    // Dispatch a final event that was not terminated by a blank line.
    dispatchEvent()
    return usageFromAccumulator(accumulator)
  }

  function push(chunk) {
    if (ended) return
    if (kind === 'json') pushJson(chunk)
    else if (kind === 'sse') pushSse(chunk)
  }

  function end() {
    if (!ended) {
      ended = true
      if (kind === 'json') endResult = endJson()
      else if (kind === 'sse') endResult = endSse()
      else endResult = null
    }
    if (endResult === null) return null
    return {
      inputTokens: endResult.inputTokens,
      outputTokens: endResult.outputTokens,
      totalTokens: endResult.totalTokens,
      cacheReadTokens: endResult.cacheReadTokens,
      cacheWriteTokens: endResult.cacheWriteTokens,
      costUsd: endResult.costUsd,
      billingSource: endResult.billingSource,
    }
  }

  function didTerminalSuccess() {
    return terminalSuccess
  }

  function progress() {
    return {
      observedOutputTokens: accumulator.outputTokens,
      estimatedOutputTokens: Math.max(0, Math.round(estimatedTokenUnits)),
      outputChars,
    }
  }

  return { push, end, terminalSuccess: didTerminalSuccess, progress }
}
