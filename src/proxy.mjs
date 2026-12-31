import http from 'node:http'
import https from 'node:https'

import { createAdminApi } from './admin.mjs'
import {
  extractClientCredential,
  matchClientKey,
  stripKeyFromSearch,
  withUpstreamAuthorization,
} from './auth.mjs'
import { resolveUpstreamSettings } from './config.mjs'
import {
  buildAttemptPayload,
  classifyFailure,
  detectUnavailableReason,
  isOpenAiModelListRequest,
  recognizeRequest,
  resolveNormalModel,
  retryAfterMs,
} from './routing.mjs'
import { resolveSessionId, SESSION_HEADER } from './session.mjs'
import { createUsageTap } from './usage.mjs'

/**
 * Gateway HTTP server for the OpenCode Go proxy.
 *
 * The server composes the auth, config, catalog, routing, usage, call-log, and
 * free-pool services into one zero-dependency Node process:
 *
 * - `/admin` and `/admin/*` are dispatched to the admin API before gateway
 *   auth and are never recorded in the call log. Without an `adminHtmlPath`
 *   (tests that do not mount a dashboard) every admin path is a JSON 404.
 * - Every other request must authenticate with a virtual key or the effective
 *   upstream key. Client credential carriers are stripped before forwarding.
 * - Normal virtual keys either use the requested allowlisted model or rewrite
 *   it to the normal default; legacy upstream-key clients pass through.
 * - Free virtual keys run manual-rank failover over enabled free models,
 *   retrying retryable failures with the same request context and only the
 *   model changed.
 * - Every authenticated request that reaches routing is recorded in the call
 *   log; auth failures, admin calls, malformed targets, and free-mode
 *   unsupported endpoints are not.
 */

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

// Buffered error bodies (used to relay the last failed free candidate) are
// capped at 1 MiB; anything beyond the cap is discarded.
const ERROR_BODY_CAP = 1024 * 1024

const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024
const DEFAULT_COOLDOWN_SECONDS = 600
// Free-key generations must produce meaningful output after the upstream sends
// 2xx headers. For SSE, role-only/empty chunks and comments do not count as
// output, but they are still proof that the request is alive. SubQ queues large
// requests behind 200 headers and then sends `role` plus periodic `: keep-alive`
// comments for minutes before the first effective chunk; counting that queued
// time as a failure would prematurely switch `auto` subagents from SubQ to
// Iceman. Therefore the timer is a *silence* timer: every received upstream
// chunk resets it, and only a continuous no-data gap triggers failover/504.
//
// With heartbeats flowing, the gateway waits indefinitely (the client's own
// idle timeout still applies; DSH's default pi-ai stream idle timeout is
// 300 seconds). Without any bytes, `auto` fails over after 230 seconds on the
// first candidate and 50 seconds on fallback candidates; direct free calls
// return 504 after 270 seconds. These generous silence windows keep slow
// successes from before heartbeats appear while still leaving the client a
// chance to receive the fallback result. Tests inject a short value.
const DEFAULT_FREE_FIRST_OUTPUT_SILENCE_MS = 230_000
const DEFAULT_FREE_DIRECT_FIRST_OUTPUT_SILENCE_MS = 270_000
const DEFAULT_FREE_FALLBACK_FIRST_OUTPUT_SILENCE_MS = 50_000
// Stop buffering non-output SSE chunks after this many bytes and commit the
// response anyway, so a misbehaving upstream cannot grow memory without bound.
const FREE_FIRST_OUTPUT_MAX_BUFFER_BYTES = 1024 * 1024
// Synthetic first entry in the free-key model list. Free-key generation ignores
// the requested model and always follows the free queue, so `auto` is only an
// explicit client-facing name for that automatic routing.
const AUTO_FREE_MODEL_ID = 'auto'
const AUTO_FREE_MODEL_NAME = 'Auto（免费队列自动路由）'
// Free-key local model discovery advertises conservative, client-friendly
// limits instead of the catalog's sometimes much larger provider limits.
// Clients use `limit.context` / `limit.output` for context and output budgets;
// the real catalog limits remain visible in the admin catalog.
const FREE_MODEL_DISCOVERY_CONTEXT_LIMIT = 524_288
const FREE_MODEL_DISCOVERY_OUTPUT_LIMIT = 65_536
// When a client closes right after receiving a successful terminal SSE event,
// briefly keep reading the upstream tail so trailing usage/EOF can be captured
// and the call is recorded as completed instead of 499 client_aborted.
const CLIENT_CLOSE_TERMINAL_GRACE_MS = 1000

const MESSAGES = {
  malformedRequestTarget: 'Malformed request target',
  adminNotFound: 'Admin API is not available',
  proxyAuthFailed: 'Missing or invalid gateway API key',
  upstreamKeyMissing: 'No upstream API key is configured',
  freeUnsupported: 'Free mode only supports generation endpoints, GET /v1/models, and GET /openai/v1/models',
  freeModelNotAllowed: 'Requested model is not an enabled free model; use "auto" or an enabled free model',
  invalidJson: 'Request body is not valid JSON',
  invalidRequestBody: 'Request body must be a JSON object',
  requestTooLarge: 'Request body exceeds the maximum allowed size',
  configUnavailable: 'Unable to load gateway configuration',
  internalError: 'Internal gateway error',
  clientAborted: 'Client disconnected before the response completed',
  streamFailed: 'Upstream stream failed after response headers were sent',
  upstreamFirstByteTimeout: 'Upstream first-output timeout',
  upstreamClosedBeforeData: 'Upstream closed before sending response data',
  upstreamTimeout: 'Upstream did not send response output before the first-output timeout',
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function connectionTokens(headerValue) {
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue
  if (typeof raw !== 'string') return new Set()
  return new Set(
    raw
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  )
}

/**
 * Copy client request headers, dropping hop-by-hop headers, connection-named
 * tokens, `host`, and `expect`. Credential carriers are removed separately by
 * `withUpstreamAuthorization`; `content-length` is kept unless the caller
 * rewrites the body.
 */
function copyRequestHeaders(reqHeaders) {
  const headers = {}
  if (reqHeaders === null || typeof reqHeaders !== 'object') return headers
  const tokens = connectionTokens(reqHeaders.connection)
  for (const [name, value] of Object.entries(reqHeaders)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || tokens.has(lower) || lower === 'host' || lower === 'expect') {
      continue
    }
    headers[lower] = value
  }
  return headers
}

function copyResponseHeaders(upstreamHeaders) {
  const headers = {}
  if (upstreamHeaders === null || typeof upstreamHeaders !== 'object') return headers
  const tokens = connectionTokens(upstreamHeaders.connection)
  for (const [name, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || tokens.has(lower)) continue
    headers[lower] = value
  }
  return headers
}

/**
 * Make an arbitrary model id safe for a response header value: only visible
 * ASCII is emitted, so control characters or non-ASCII ids cannot break or
 * inject headers.
 */
function safeHeaderValue(value) {
  return String(value).replace(/[^\x20-\x7E]/g, '?')
}

function diagnosticHeaders(model, attempts) {
  const headers = { 'x-opencode-proxy-attempts': String(attempts) }
  if (typeof model === 'string' && model !== '') {
    headers['x-opencode-proxy-model'] = safeHeaderValue(model)
  }
  return headers
}

function errorBody(code, message) {
  return { error: { type: 'proxy_error', code, message } }
}

function errorMessage(error) {
  if (
    error !== null
    && typeof error === 'object'
    && typeof error.message === 'string'
    && error.message.trim() !== ''
  ) {
    return error.message
  }
  return 'unknown upstream error'
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function isAdminPath(pathname) {
  return pathname === '/admin' || pathname.startsWith('/admin/')
}

function isGeminiStreamPath(pathname) {
  return /:streamGenerateContent\/?$/.test(pathname)
}

function isStreamRequest(route, bodyJson) {
  if (route.protocol === 'gemini') return isGeminiStreamPath(route.pathname)
  return isPlainObject(bodyJson) && bodyJson.stream === true
}

function resolveCooldownSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  return DEFAULT_COOLDOWN_SECONDS
}

function resolveMaxBodyBytes(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  return DEFAULT_MAX_BODY_BYTES
}

/**
 * Merge a request target's pathname/search under the effective upstream base
 * URL.
 *
 * Resolution is forced path-relative with `./` so a crafted request target
 * such as `/http://host/path` can never replace the configured upstream origin
 * or bypass its base path: WHATWG URL parsing would otherwise treat the
 * stripped pathname as an absolute or protocol-relative URL. Leading slashes
 * and backslashes are stripped first, and the explicit scheme/origin/base-path
 * assertions are defense in depth for any future caller.
 */
function buildTarget(baseUrl, pathname, search) {
  const base = new URL(baseUrl)
  const relative = `${String(pathname).replace(/^[/\\]+/, '')}${search}`
  const target = new URL(`./${relative}`, base)
  if (
    target.protocol !== base.protocol
    || target.origin !== base.origin
    || !target.pathname.startsWith(base.pathname)
  ) {
    throw new Error('Upstream target escaped the configured base URL')
  }
  return target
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

function writeJsonResponse(res, status, payload, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    if (!res.writableEnded && !res.destroyed) res.end()
    return
  }
  const body = JSON.stringify(payload)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  }
  res.writeHead(status, headers)
  res.end(body)
}

/**
 * Build the OpenAI-style model listing returned to free-key clients at
 * `GET /openai/v1/models`. It contains a synthetic `auto` entry first (when at
 * least one free model is enabled) followed by enabled free-queue models, in
 * queue order, using display names from the current catalog. Every entry
 * (including `auto`) advertises the fixed discovery limits 524288 context /
 * 65536 output instead of the catalog's upstream limits. The listing is local
 * (no upstream request and no call-log entry).
 */
function buildFreeModelList({ config, catalog, freePool, now }) {
  let catalogModels = []
  try {
    const snapshot = catalog?.snapshot?.()
    if (Array.isArray(snapshot?.models)) catalogModels = snapshot.models
  } catch {}

  const modelsById = new Map()
  for (const model of catalogModels) {
    if (
      model !== null
      && typeof model === 'object'
      && typeof model.id === 'string'
      && model.id !== ''
    ) {
      modelsById.set(model.id, model)
    }
  }

  const configured = Array.isArray(config?.models?.freeModels)
    ? config.models.freeModels
    : []
  const queue = freePool && typeof freePool.snapshot === 'function'
    ? freePool.snapshot(configured)
    : []
  const created = Math.floor(readClock(now).getTime() / 1000)
  const data = []
  for (const entry of queue) {
    if (entry?.enabled !== true || typeof entry.id !== 'string' || entry.id === '') continue
    const model = modelsById.get(entry.id)
    const name =
      model && typeof model.name === 'string' && model.name !== '' ? model.name : entry.id
    const item = {
      id: entry.id,
      object: 'model',
      created,
      owned_by: 'opencode-go-proxy',
      name,
      limit: {
        context: FREE_MODEL_DISCOVERY_CONTEXT_LIMIT,
        output: FREE_MODEL_DISCOVERY_OUTPUT_LIMIT,
      },
    }
    data.push(item)
  }
  if (data.length > 0 && !data.some((item) => item.id === AUTO_FREE_MODEL_ID)) {
    data.unshift({
      id: AUTO_FREE_MODEL_ID,
      object: 'model',
      created,
      owned_by: 'opencode-go-proxy',
      name: AUTO_FREE_MODEL_NAME,
      limit: {
        context: FREE_MODEL_DISCOVERY_CONTEXT_LIMIT,
        output: FREE_MODEL_DISCOVERY_OUTPUT_LIMIT,
      },
    })
  }
  return { object: 'list', data }
}

/**
 * Buffer a generation request body up to `maxBytes`. Resolves with
 * `{ ok: true, bytes }` on success or `{ ok: false, reason }` where `reason` is
 * `'too_large'`, `'aborted'`, or `'error'`. The caller drains the request via
 * `req.resume()` for the `too_large` case.
 */
function readRequestBody(req, maxBytes, signal) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false

    const finish = (result) => {
      if (settled) return
      settled = true
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('aborted', onAborted)
      req.off('error', onError)
      req.off('close', onClose)
      signal?.removeEventListener?.('abort', onAbort)
      resolve(result)
    }
    const onData = (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        finish({ ok: false, reason: 'too_large' })
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => finish({ ok: true, bytes: Buffer.concat(chunks, size) })
    const onAborted = () => finish({ ok: false, reason: 'aborted' })
    const onError = () => finish({ ok: false, reason: 'error' })
    const onClose = () => {
      if (!req.readableEnded) finish({ ok: false, reason: 'aborted' })
    }
    const onAbort = () => finish({ ok: false, reason: 'aborted' })

    if (signal?.aborted) {
      finish({ ok: false, reason: 'aborted' })
      return
    }
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('aborted', onAborted)
    req.on('error', onError)
    req.on('close', onClose)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * Send one upstream attempt and resolve once response headers arrive.
 * `streamBody` (passthrough) pipes the client request into the upstream
 * request; otherwise the buffered `body` is written and ended.
 *
 * The created request/response are tracked on `scope` so a client abort can
 * destroy them, and the request-level `AbortSignal` aborts the attempt.
 */
function beginUpstreamRequest({ target, method, headers, body = null, streamBody = null, scope }) {
  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http
    let settled = false
    let upstreamReq
    try {
      upstreamReq = transport.request(
        target,
        { method, headers, signal: scope.abortController.signal },
        (upstreamRes) => {
          // Always keep an error listener attached: once streaming cleanup
          // removes its own handler, late socket errors must not crash us.
          upstreamRes.on('error', () => {})
          scope.currentUpstreamRes = upstreamRes
          if (settled) {
            try {
              upstreamRes.resume()
            } catch {}
            return
          }
          settled = true
          resolve({ upstreamReq, upstreamRes })
        },
      )
    } catch (error) {
      reject(error)
      return
    }

    scope.currentUpstreamReq = upstreamReq
    upstreamReq.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })

    if (streamBody !== null && streamBody !== undefined) {
      streamBody.once('error', () => {
        try {
          upstreamReq.destroy()
        } catch {}
      })
      streamBody.pipe(upstreamReq)
    } else if (body !== null && body !== undefined) {
      upstreamReq.end(body)
    } else {
      upstreamReq.end()
    }
  })
}

/**
 * Consume a failed upstream response body for classification/relay, keeping at
 * most 1 MiB. Resolves with `{ body, truncated }`.
 */
function readErrorBody(upstreamRes) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false

    const cleanup = () => {
      upstreamRes.off('data', onData)
      upstreamRes.off('end', onEnd)
      upstreamRes.off('aborted', onAborted)
      upstreamRes.off('error', onError)
      upstreamRes.off('close', onClose)
    }
    const finish = (truncated) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ body: Buffer.concat(chunks, size), truncated })
    }
    const onData = (chunk) => {
      const remaining = ERROR_BODY_CAP - size
      if (chunk.length > remaining) {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining))
          size += remaining
        }
        finish(true)
        try {
          upstreamRes.destroy()
        } catch {}
        return
      }
      chunks.push(chunk)
      size += chunk.length
    }
    const onEnd = () => finish(false)
    const onAborted = () => finish(false)
    const onError = () => finish(false)
    const onClose = () => {
      if (!upstreamRes.complete) finish(false)
    }

    upstreamRes.on('data', onData)
    upstreamRes.on('end', onEnd)
    upstreamRes.on('aborted', onAborted)
    upstreamRes.on('error', onError)
    upstreamRes.on('close', onClose)
  })
}

/**
 * Merge a streaming usage tap's live progress into an active-call tracker.
 * Best-effort only: token/speed display must never affect request forwarding.
 */
function updateActiveProgress(live, tap) {
  if (!live || live.finished || !tap || typeof tap.progress !== 'function') return
  let progress
  try {
    progress = tap.progress()
  } catch {
    return
  }
  if (!progress || typeof progress !== 'object') return
  if (progress.observedOutputTokens === null || typeof progress.observedOutputTokens === 'number') {
    live.observedOutputTokens = progress.observedOutputTokens
  }
  if (typeof progress.estimatedOutputTokens === 'number' && Number.isFinite(progress.estimatedOutputTokens)) {
    live.estimatedOutputTokens = Math.max(0, progress.estimatedOutputTokens)
  }
  if (typeof progress.outputChars === 'number' && Number.isFinite(progress.outputChars)) {
    live.outputChars = Math.max(0, progress.outputChars)
  }
  const tokens = Math.max(live.observedOutputTokens ?? 0, live.estimatedOutputTokens)
  if (live.firstOutputPerfMs === null && (tokens > 0 || live.outputChars > 0)) {
    live.firstOutputPerfMs = performance.now()
  }
}

/**
 * Stream an upstream response to the client chunk by chunk, tapping a copy of
 * every chunk for best-effort usage extraction. Chunks are written to the
 * client synchronously as they arrive; the tap never delays, mutates, or
 * buffers the client stream.
 *
 * Resolves with `{ status, outcome, usage }` where `outcome` is:
 * - `'completed'`: the upstream response ended and was fully forwarded.
 * - `'aborted'`: the client disconnected before completion.
 * - `'failed'`: the upstream stream failed/closed prematurely after headers;
 *   the client response is destroyed.
 */
function streamUpstreamResponse({
  upstreamRes,
  upstreamReq,
  res,
  scope,
  statusMessage,
  extraHeaders,
  initialChunks = [],
  initialEnd = false,
}) {
  return new Promise((resolve) => {
    const status = typeof upstreamRes.statusCode === 'number' ? upstreamRes.statusCode : 502
    const headers = copyResponseHeaders(upstreamRes.headers)
    if (extraHeaders) {
      for (const [name, value] of Object.entries(extraHeaders)) {
        if (value !== undefined && value !== null) headers[name] = value
      }
    }
    const tap = createUsageTap({ contentType: upstreamRes.headers['content-type'] })

    let settled = false
    let usage = null
    let clientClosed = false
    let draining = false
    let drainTimer = null
    const live = scope.live ?? null
    scope.streaming = true
    if (live) live.phase = 'streaming'

    const terminalSeen = () => {
      try {
        return tap.terminalSuccess() === true
      } catch {
        return false
      }
    }
    const safeTapEnd = () => {
      try {
        return tap.end()
      } catch {
        return null
      }
    }
    const cleanup = () => {
      upstreamRes.off('data', onData)
      upstreamRes.off('end', onEnd)
      upstreamRes.off('error', onUpstreamError)
      upstreamRes.off('aborted', onUpstreamAborted)
      upstreamRes.off('close', onUpstreamClose)
      res.off('drain', onDrain)
      res.off('close', onResGone)
      res.off('error', onResError)
      if (drainTimer !== null) {
        clearTimeout(drainTimer)
        drainTimer = null
      }
    }
    const finish = (outcome) => {
      if (settled) return
      settled = true
      scope.streaming = false
      cleanup()
      if (scope.currentUpstreamRes === upstreamRes) scope.currentUpstreamRes = null
      if (scope.currentUpstreamReq === upstreamReq) scope.currentUpstreamReq = null
      resolve({ status, outcome, usage })
    }
    const finishCompleted = ({ destroyUpstream = false } = {}) => {
      if (settled) return
      usage = safeTapEnd()
      finish('completed')
      if (destroyUpstream) {
        try {
          upstreamRes.destroy()
        } catch {}
        try {
          upstreamReq.destroy()
        } catch {}
      }
    }
    const abortForClient = () => {
      if (settled) return
      clientClosed = true
      scope.clientClosed = true
      scope.clientAborted = true
      try {
        scope.abortController.abort()
      } catch {}
      try {
        upstreamRes.destroy()
      } catch {}
      try {
        upstreamReq.destroy()
      } catch {}
      finish('aborted')
    }
    const failStream = () => {
      if (settled) return
      if (draining) {
        // The client already observed a successful terminal SSE event; keep
        // the completion result and finalize any usage captured so far.
        finishCompleted({ destroyUpstream: true })
        return
      }
      if (scope.clientAborted) {
        finish('aborted')
        return
      }
      usage = safeTapEnd()
      scope.serverClosing = true
      try {
        res.destroy()
      } catch {}
      try {
        upstreamRes.destroy()
      } catch {}
      finish('failed')
    }
    const onData = (chunk) => {
      try {
        tap.push(chunk)
      } catch {
        // Usage extraction is best-effort and must never affect the stream.
      }
      updateActiveProgress(live, tap)
      if (clientClosed || res.destroyed || res.writableEnded) return
      try {
        if (!res.write(chunk)) upstreamRes.pause()
      } catch {
        // The client socket failed; the response close handler settles us.
      }
    }
    const onDrain = () => {
      if (!upstreamRes.destroyed) upstreamRes.resume()
    }
    const onEnd = () => {
      if (settled) return
      if (scope.clientAborted) {
        finish('aborted')
        return
      }
      if (draining) {
        finishCompleted()
        return
      }
      usage = safeTapEnd()
      if (!clientClosed && !res.writableEnded && !res.destroyed) {
        try {
          res.end()
        } catch {}
      }
      finish('completed')
    }
    const onUpstreamError = () => failStream()
    const onUpstreamAborted = () => failStream()
    const onUpstreamClose = () => {
      if (settled) return
      if (upstreamRes.complete && upstreamRes.readableEnded) {
        onEnd()
        return
      }
      failStream()
    }
    const onResGone = () => {
      if (settled) return
      clientClosed = true
      scope.clientClosed = true
      if (res.writableEnded) {
        finishCompleted()
        return
      }
      if (scope.serverClosing) {
        finish('failed')
        return
      }
      if (draining) return
      if (!terminalSeen()) {
        abortForClient()
        return
      }
      // The client closed after receiving a successful terminal SSE event
      // (for example stopping at finish_reason/[DONE] instead of waiting for
      // socket EOF). Drain briefly for trailing usage/EOF, then record the
      // response as completed instead of 499 client_aborted.
      draining = true
      try {
        upstreamRes.resume()
      } catch {}
      drainTimer = setTimeout(() => {
        drainTimer = null
        finishCompleted({ destroyUpstream: true })
      }, CLIENT_CLOSE_TERMINAL_GRACE_MS)
    }
    const onResError = onResGone

    try {
      if (statusMessage) res.writeHead(status, statusMessage, headers)
      else res.writeHead(status, headers)
      res.flushHeaders()
    } catch {
      scope.serverClosing = true
      try {
        res.destroy()
      } catch {}
      try {
        upstreamRes.destroy()
      } catch {}
      finish('failed')
      return
    }

    res.on('drain', onDrain)
    res.on('close', onResGone)
    res.on('error', onResError)
    upstreamRes.on('data', onData)
    upstreamRes.on('end', onEnd)
    upstreamRes.on('error', onUpstreamError)
    upstreamRes.on('aborted', onUpstreamAborted)
    upstreamRes.on('close', onUpstreamClose)

    if (scope.clientAborted || res.destroyed) {
      if (scope.serverClosing) finish('failed')
      else onResGone()
      return
    }
    for (const chunk of initialChunks) {
      onData(chunk)
      if (settled) return
    }
    if (initialEnd === true) {
      onEnd()
      return
    }
    if (initialChunks.length > 0) {
      // The whole body may have been consumed before the handoff (for example
      // a small JSON response), so `end`/`close` can have fired before these
      // listeners were attached. Finish now when the stream is already done.
      if (upstreamRes.readableEnded || (upstreamRes.complete && upstreamRes.readableLength === 0)) {
        onEnd()
        return
      }
      try {
        upstreamRes.resume()
      } catch {}
    }
  })
}

/**
 * Read the first meaningful output chunk from a 2xx upstream response. For SSE
 * responses, chunks are buffered while they only contain role markers, empty
 * deltas, usage, or comments; the function resolves once the usage tap sees
 * output text, estimated output tokens, or a successful terminal event. Any
 * upstream data chunk — including a role marker or a `: keep-alive` comment —
 * re-arms the silence timer, because a queued SubQ request stays alive that
 * way for minutes even without visible output. Only a continuous no-data gap
 * (or a non-SSE body that never arrives) is treated as a timeout. This lets
 * `auto` fail over when an upstream goes silent after an initial role chunk
 * without abandoning requests that are merely queued. Non-SSE bodies resolve
 * on their first byte, as before. The upstream is left paused and all
 * buffered chunks are returned so the caller can commit client headers and
 * replay them through `streamUpstreamResponse` without losing data. Resolves
 * with:
 * - `{ kind: 'data', chunks }`: meaningful output (or non-SSE first bytes) arrived;
 * - `{ kind: 'end', chunks }`: the response ended (`chunks` may be empty);
 * - `{ kind: 'timeout' }`: the upstream sent nothing for `timeoutMs` while
 *   waiting for meaningful output;
 * - `{ kind: 'error' }`: the upstream errored, aborted, or closed first.
 * The caller owns cleanup (destroying the upstream on timeout/error); client
 * aborts are reported as `error` and the caller checks `scope.clientAborted`.
 */
function readFirstOutputChunk(upstreamRes, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const hasTimeout =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    const chunks = []
    let bufferedBytes = 0
    const contentType = upstreamRes.headers?.['content-type']
    const sse =
      typeof contentType === 'string'
      && contentType.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream'
    const tap = sse ? createUsageTap({ contentType }) : null
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      upstreamRes.off('data', onData)
      upstreamRes.off('end', onEnd)
      upstreamRes.off('error', onError)
      upstreamRes.off('aborted', onError)
      upstreamRes.off('close', onClose)
      resolve(result)
    }
    const pause = () => {
      try {
        upstreamRes.pause()
      } catch {}
    }
    const armSilenceTimer = () => {
      if (settled || !hasTimeout) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        pause()
        finish({ kind: 'timeout' })
      }, timeoutMs)
    }
    const onData = (chunk) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      chunks.push(data)
      bufferedBytes += data.length
      // Any bytes from upstream (including role-only SSE chunks, empty deltas,
      // usage, and `: keep-alive` comments) prove the request is still alive.
      // Re-arm before checking meaningful output so queued requests are not cut
      // off while heartbeats keep arriving.
      armSilenceTimer()
      if (!sse) {
        pause()
        finish({ kind: 'data', chunks })
        return
      }
      try {
        tap.push(data)
      } catch {
        // Detection is best-effort; a parse failure must not break forwarding.
      }
      let meaningful = false
      try {
        const progress = tap.progress()
        meaningful =
          progress.outputChars > 0
          || progress.estimatedOutputTokens > 0
          || tap.terminalSuccess()
      } catch {}
      if (meaningful || bufferedBytes >= FREE_FIRST_OUTPUT_MAX_BUFFER_BYTES) {
        pause()
        finish({ kind: 'data', chunks })
      }
    }
    const onEnd = () => finish({ kind: 'end', chunks })
    const onError = () => finish({ kind: 'error' })
    const onClose = () => finish({ kind: 'error' })

    upstreamRes.on('data', onData)
    upstreamRes.on('end', onEnd)
    upstreamRes.on('error', onError)
    upstreamRes.on('aborted', onError)
    upstreamRes.on('close', onClose)
    armSilenceTimer()
    try {
      upstreamRes.resume()
    } catch {}
  })
}

/**
 * Create the gateway HTTP server.
 *
 * @param {object} options
 * @param {object} options.runtime Runtime config from `loadRuntimeConfig`.
 * @param {object} options.configStore Persistent config store.
 * @param {object} options.catalog Model catalog service (used by the admin API and free-model discovery).
 * @param {object} options.callLog Call log (`record`, `list`, `summary`, `count`).
 * @param {object} options.freePool Free-model cooldown/failover pool.
 * @param {object | null} [options.freeModelNoticeStore] Persistent new-free-model
 *   discovery state used by the admin API (optional; absent in minimal tests).
 * @param {string | null} [options.adminHtmlPath] Dashboard HTML path; when
 *   non-null the admin API is mounted inside the gateway.
 * @param {() => Date} [options.now] Clock used for call timestamps and Retry-After math.
 * @param {number} [options.freeFirstByteTimeoutMs] Override the free-key
 *   first-output silence timeout for every candidate (defaults: auto first
 *   candidate 230000 ms, direct free model 270000 ms, auto fallback candidates
 *   50000 ms; tests inject a short value). The option keeps its historical
 *   name; for SSE, role-only chunks do not count as output, but any upstream
 *   data (including role chunks and keep-alive comments) resets the timer.
 * @returns {http.Server}
 */
export function createGatewayServer({
  runtime,
  configStore,
  catalog,
  callLog,
  freePool,
  freeModelNoticeStore = null,
  adminHtmlPath = null,
  goUsageFetchImpl = fetch,
  goUsagePollIntervalMs = undefined,
  now = () => new Date(),
  freeFirstByteTimeoutMs = undefined,
}) {
  const startedAt = readClock(now)
  const injectedFirstOutputTimeoutMs =
    typeof freeFirstByteTimeoutMs === 'number'
    && Number.isFinite(freeFirstByteTimeoutMs)
    && freeFirstByteTimeoutMs > 0
      ? freeFirstByteTimeoutMs
      : null

  function resolveFirstOutputTimeoutMs(requestedModel, candidateIndex) {
    if (injectedFirstOutputTimeoutMs !== null) return injectedFirstOutputTimeoutMs
    if (requestedModel !== AUTO_FREE_MODEL_ID) return DEFAULT_FREE_DIRECT_FIRST_OUTPUT_SILENCE_MS
    return candidateIndex === 0
      ? DEFAULT_FREE_FIRST_OUTPUT_SILENCE_MS
      : DEFAULT_FREE_FALLBACK_FIRST_OUTPUT_SILENCE_MS
  }
  let activeRequests = 0
  const activeCalls = new Map()
  let activeCallSequence = 0

  function beginActiveCall({ mode, keySource, context }) {
    const live = {
      id: `active-${++activeCallSequence}`,
      startedAt: readClock(now).toISOString(),
      startedPerfMs: performance.now(),
      mode,
      keySource,
      context,
      phase: 'waiting',
      observedOutputTokens: null,
      estimatedOutputTokens: 0,
      outputChars: 0,
      firstOutputPerfMs: null,
      finished: false,
    }
    activeCalls.set(live.id, live)
    return live
  }

  function finishActiveCall(live) {
    if (!live || live.finished) return
    live.finished = true
    activeCalls.delete(live.id)
  }

  function snapshotActiveCalls() {
    const nowPerf = performance.now()
    const snapshots = []
    for (const live of activeCalls.values()) {
      if (live.finished) continue
      const context = live.context && typeof live.context === 'object' ? live.context : {}
      const observed = typeof live.observedOutputTokens === 'number' ? live.observedOutputTokens : null
      const estimated = typeof live.estimatedOutputTokens === 'number' ? live.estimatedOutputTokens : 0
      const outputTokens = Math.max(observed ?? 0, estimated)
      let tokensPerSecond = null
      if (outputTokens > 0) {
        const anchor = live.firstOutputPerfMs ?? live.startedPerfMs
        const seconds = Math.max(0.5, Math.max(0, nowPerf - anchor) / 1000)
        tokensPerSecond = Math.round((outputTokens / seconds) * 10) / 10
      }
      snapshots.push({
        id: live.id,
        startedAt: live.startedAt,
        elapsedMs: Math.max(0, Math.round(nowPerf - live.startedPerfMs)),
        mode: typeof context.mode === 'string' ? context.mode : live.mode,
        keySource: typeof context.keySource === 'string' ? context.keySource : live.keySource,
        protocol: typeof context.protocol === 'string' ? context.protocol : 'passthrough',
        requestedModel:
          typeof context.requestedModel === 'string' && context.requestedModel !== ''
            ? context.requestedModel
            : null,
        actualModel:
          typeof context.actualModel === 'string' && context.actualModel !== ''
            ? context.actualModel
            : null,
        stream: context.stream === true,
        phase: live.phase === 'streaming' ? 'streaming' : 'waiting',
        outputTokens,
        estimated: outputTokens > 0 && (observed === null || estimated > observed),
        outputChars: live.outputChars,
        tokensPerSecond,
      })
    }
    snapshots.sort((left, right) => right.startedAt.localeCompare(left.startedAt) || right.id.localeCompare(left.id))
    return snapshots
  }

  // Live runtime info for the admin API and diagnostics.
  function getRuntimeInfo() {
    const current = readClock(now)
    const uptimeMs = Math.max(0, current.getTime() - startedAt.getTime())
    return {
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.floor(uptimeMs / 1000),
      activeRequests,
      activeCalls: snapshotActiveCalls(),
    }
  }

  // The admin API is only mounted when a dashboard HTML path is supplied;
  // without it every /admin path keeps returning a JSON 404 before auth.
  const adminApi =
    adminHtmlPath !== null && adminHtmlPath !== undefined
      ? createAdminApi({
          runtime,
          configStore,
          catalog,
          callLog,
          freePool,
          freeModelNoticeStore,
          adminHtmlPath,
          getRuntimeInfo,
          fetchImpl: goUsageFetchImpl,
          goUsagePollIntervalMs,
          now,
        })
      : null

  function applySessionHeader(headers, req) {
    const sessionId = resolveSessionId(req.headers, runtime?.sessionId)
    if (typeof sessionId === 'string' && sessionId !== '') {
      headers[SESSION_HEADER] = sessionId
    }
    return headers
  }

  function buildGenerationHeaders(req, upstreamKey, body) {
    let headers = copyRequestHeaders(req.headers)
    headers = withUpstreamAuthorization(headers, upstreamKey)
    headers = applySessionHeader(headers, req)
    // Usage metadata must be parseable, so model-aware requests never ask for
    // a compressed upstream response.
    headers['accept-encoding'] = 'identity'
    headers['content-length'] = String(body === null || body === undefined ? 0 : body.length)
    return headers
  }

  /**
   * Stream an upstream response to the client and record the resulting call
   * (including client aborts and mid-stream failures).
   */
  async function streamAndRecord({
    res,
    scope,
    upstreamRes,
    upstreamReq,
    statusMessage,
    extraHeaders,
    recordCall,
    initialChunks = [],
    initialEnd = false,
  }) {
    const status = typeof upstreamRes.statusCode === 'number' ? upstreamRes.statusCode : 502
    const result = await streamUpstreamResponse({
      upstreamRes,
      upstreamReq,
      res,
      scope,
      statusMessage,
      extraHeaders,
      initialChunks,
      initialEnd,
    })
    if (result.outcome === 'aborted' || scope.clientAborted) {
      recordCall({
        status: 499,
        ok: false,
        error: { code: 'client_aborted', message: MESSAGES.clientAborted },
      })
      return
    }
    if (result.outcome === 'failed') {
      recordCall({
        status,
        ok: false,
        error: { code: 'stream_failed', message: MESSAGES.streamFailed },
      })
      return
    }
    const ok = status >= 200 && status < 300
    recordCall({
      status,
      ok,
      ...(ok ? {} : { error: { code: 'upstream_error', message: `Upstream returned HTTP ${status}` } }),
      ...(result.usage
        ? {
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            totalTokens: result.usage.totalTokens,
            cacheReadTokens: result.usage.cacheReadTokens,
            cacheWriteTokens: result.usage.cacheWriteTokens,
            costUsd: result.usage.costUsd,
            billingSource: result.usage.billingSource,
          }
        : {}),
    })
  }

  /**
   * Forward a non-generation request (or a legacy upstream-key request)
   * transparently: stream the request body, strip client credential carriers,
   * inject upstream auth and the session header, and relay the response while
   * tapping usage. Retries never happen on this path.
   */
  async function passthroughRequest({ req, res, incoming, upstream, scope, context, recordCall }) {
    const forwardSearch = stripKeyFromSearch(incoming.search)
    const target = buildTarget(upstream.baseUrl, incoming.pathname, forwardSearch)
    let headers = copyRequestHeaders(req.headers)
    headers = withUpstreamAuthorization(headers, upstream.apiKey)
    headers = applySessionHeader(headers, req)

    let response
    try {
      response = await beginUpstreamRequest({
        target,
        method: req.method,
        headers,
        streamBody: req,
        scope,
      })
    } catch (error) {
      if (scope.clientAborted) {
        context.attempts = [{ model: null, status: null, outcome: 'aborted' }]
        recordCall({
          status: 499,
          ok: false,
          error: { code: 'client_aborted', message: MESSAGES.clientAborted },
        })
        return
      }
      const message = `Upstream request failed: ${errorMessage(error)}`
      context.attempts = [{ model: null, status: 502, outcome: 'unreachable' }]
      writeJsonResponse(res, 502, errorBody('upstream_unreachable', message))
      recordCall({
        status: 502,
        ok: false,
        error: { code: 'upstream_unreachable', message },
      })
      return
    }

    const { upstreamReq, upstreamRes } = response
    if (scope.clientAborted) {
      try {
        upstreamRes.destroy()
      } catch {}
      context.attempts = [{ model: null, status: null, outcome: 'aborted' }]
      recordCall({
        status: 499,
        ok: false,
        error: { code: 'client_aborted', message: MESSAGES.clientAborted },
      })
      return
    }
    const status = typeof upstreamRes.statusCode === 'number' ? upstreamRes.statusCode : 502
    context.attempts = [
      { model: null, status, outcome: status >= 200 && status < 300 ? 'success' : 'relayed' },
    ]
    await streamAndRecord({
      res,
      scope,
      upstreamRes,
      upstreamReq,
      statusMessage: upstreamRes.statusMessage,
      extraHeaders: null,
      recordCall,
    })
  }

  /** Normal virtual-key generation: one allowlisted/default model, no retry. */
  async function handleNormalGeneration({ req, res, upstream, config, route, bodyBytes, bodyJson, scope, context, recordCall }) {
    const plan = resolveNormalModel(route.requestedModel, config?.models)
    if (plan.error) {
      writeJsonResponse(res, plan.error.status, errorBody(plan.error.code, plan.error.message))
      recordCall({
        status: plan.error.status,
        ok: false,
        error: { code: plan.error.code, message: plan.error.message },
      })
      return
    }

    const targetModel = plan.model
    context.actualModel = targetModel
    const payload = buildAttemptPayload({ route, bodyBytes, bodyJson, targetModel })
    const target = buildTarget(
      upstream.baseUrl,
      payload.pathname,
      stripKeyFromSearch(payload.search),
    )
    const headers = buildGenerationHeaders(req, upstream.apiKey, payload.body)

    let response
    try {
      response = await beginUpstreamRequest({
        target,
        method: 'POST',
        headers,
        body: payload.body,
        scope,
      })
    } catch (error) {
      if (scope.clientAborted) {
        context.attempts = [{ model: targetModel, status: null, outcome: 'aborted' }]
        recordCall({
          status: 499,
          ok: false,
          error: { code: 'client_aborted', message: MESSAGES.clientAborted },
        })
        return
      }
      const message = `Upstream request failed: ${errorMessage(error)}`
      context.attempts = [{ model: targetModel, status: 502, outcome: 'unreachable' }]
      writeJsonResponse(
        res,
        502,
        errorBody('upstream_unreachable', message),
        diagnosticHeaders(targetModel, 1),
      )
      recordCall({
        status: 502,
        ok: false,
        error: { code: 'upstream_unreachable', message },
      })
      return
    }

    const { upstreamReq, upstreamRes } = response
    if (scope.clientAborted) {
      try {
        upstreamRes.destroy()
      } catch {}
      context.attempts = [{ model: targetModel, status: null, outcome: 'aborted' }]
      recordCall({
        status: 499,
        ok: false,
        error: { code: 'client_aborted', message: MESSAGES.clientAborted },
      })
      return
    }
    const status = typeof upstreamRes.statusCode === 'number' ? upstreamRes.statusCode : 502
    const ok = status >= 200 && status < 300
    context.attempts = [{ model: targetModel, status, outcome: ok ? 'success' : 'relayed' }]
    await streamAndRecord({
      res,
      scope,
      upstreamRes,
      upstreamReq,
      statusMessage: upstreamRes.statusMessage,
      extraHeaders: diagnosticHeaders(targetModel, 1),
      recordCall,
    })
  }

  /**
   * Free virtual-key generation. `model: "auto"` auto-routes over the enabled
   * free queue (manual-rank failover); an enabled free model id is called
   * directly without switching to another candidate. Any other model is
   * rejected locally.
   */
  async function handleFreeGeneration({ req, res, upstream, config, route, bodyBytes, bodyJson, scope, context, recordCall }) {
    const requestedModel = route?.requestedModel
    let candidates
    if (requestedModel === AUTO_FREE_MODEL_ID) {
      const selection = freePool.select(config?.models?.freeModels)
      if (selection.error) {
        const { status, code, message, retryAfterSeconds } = selection.error
        const extraHeaders = {}
        if (
          typeof retryAfterSeconds === 'number'
          && Number.isFinite(retryAfterSeconds)
          && retryAfterSeconds > 0
        ) {
          extraHeaders['retry-after'] = String(Math.max(1, Math.ceil(retryAfterSeconds)))
        }
        writeJsonResponse(res, status, errorBody(code, message), extraHeaders)
        recordCall({ status, ok: false, error: { code, message } })
        return
      }
      candidates = selection.models
    } else {
      // Direct calls honor the model forwarded by the client (e.g. an agent
      // app that cannot fetch /models). They only target that enabled free
      // model; cooldown or learned-unavailable state does not block an
      // explicit request (a success clears the mark), and there is no failover
      // to another candidate.
      const enabledFree = freePool
        .snapshot(config?.models?.freeModels)
        .filter((entry) => entry.enabled === true)
      const direct =
        typeof requestedModel === 'string'
          ? enabledFree.find((entry) => entry.id === requestedModel)
          : undefined
      if (direct === undefined) {
        const status = 400
        const code = 'free_model_not_allowed'
        const message = MESSAGES.freeModelNotAllowed
        writeJsonResponse(res, status, errorBody(code, message))
        recordCall({ status, ok: false, error: { code, message } })
        return
      }
      candidates = [direct.id]
    }

    const cooldownSeconds = resolveCooldownSeconds(config?.freePolicy?.cooldownSeconds)
    let lastResponseFailure = null
    let lastUnreachableError = null
    let sawTimeout = false

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]
      if (scope.clientAborted) {
        recordCall({
          status: 499,
          ok: false,
          error: { code: 'client_aborted', message: MESSAGES.clientAborted },
        })
        return
      }

      context.actualModel = candidate
      // `auto` can route the same request to different free models. Encrypted
      // reasoning replay is model-bound: SubQ's reasoning details make Iceman
      // reject the request with 400 Invalid request. Strip those provider-
      // specific fields for auto attempts so failover stays portable; direct
      // model requests keep their replay payload unchanged.
      const payload = buildAttemptPayload({
        route,
        bodyBytes,
        bodyJson,
        targetModel: candidate,
        stripReasoningReplay: requestedModel === AUTO_FREE_MODEL_ID,
      })
      const target = buildTarget(
        upstream.baseUrl,
        payload.pathname,
        stripKeyFromSearch(payload.search),
      )
      const headers = buildGenerationHeaders(req, upstream.apiKey, payload.body)

      let response
      try {
        response = await beginUpstreamRequest({
          target,
          method: 'POST',
          headers,
          body: payload.body,
          scope,
        })
      } catch (error) {
        if (scope.clientAborted) {
          context.attempts = [
            ...context.attempts,
            { model: candidate, status: null, outcome: 'aborted' },
          ]
          recordCall({
            status: 499,
            ok: false,
            error: { code: 'client_aborted', message: MESSAGES.clientAborted },
          })
          return
        }
        // Connection failures are retryable and transient: try the next candidate
        // without applying the long cooldown.
        context.attempts = [
          ...context.attempts,
          { model: candidate, status: 502, outcome: 'unreachable' },
        ]
        freePool.markFailure(candidate, { status: null, cooldownMs: 0 })
        lastUnreachableError = error
        continue
      }

      const { upstreamReq, upstreamRes } = response
      if (scope.clientAborted) {
        try {
          upstreamRes.destroy()
        } catch {}
        context.attempts = [
          ...context.attempts,
          { model: candidate, status: null, outcome: 'aborted' },
        ]
        recordCall({
          status: 499,
          ok: false,
          error: { code: 'client_aborted', message: MESSAGES.clientAborted },
        })
        return
      }

      const status = typeof upstreamRes.statusCode === 'number' ? upstreamRes.statusCode : 502
      context.actualModel = candidate

      if (status >= 200 && status < 300) {
        // Hold the 2xx response headers until the first meaningful output
        // arrives. Free upstreams occasionally return 200 headers and then
        // stay silent for minutes; wait long enough for slow successes, then
        // abort and let the failover loop try the next candidate (or report a
        // 504 for a direct free call) instead of hanging until the client
        // disconnects.
        const first = await readFirstOutputChunk(
          upstreamRes,
          resolveFirstOutputTimeoutMs(requestedModel, index),
        )
        if (scope.clientAborted || res.destroyed) {
          try {
            upstreamRes.destroy()
          } catch {}
          try {
            upstreamReq.destroy()
          } catch {}
          if (scope.currentUpstreamRes === upstreamRes) scope.currentUpstreamRes = null
          if (scope.currentUpstreamReq === upstreamReq) scope.currentUpstreamReq = null
          context.attempts = [
            ...context.attempts,
            { model: candidate, status, outcome: 'aborted' },
          ]
          recordCall({
            status: 499,
            ok: false,
            error: { code: 'client_aborted', message: MESSAGES.clientAborted },
          })
          return
        }
        if (first.kind === 'timeout') {
          try {
            upstreamRes.destroy()
          } catch {}
          try {
            upstreamReq.destroy()
          } catch {}
          if (scope.currentUpstreamRes === upstreamRes) scope.currentUpstreamRes = null
          if (scope.currentUpstreamReq === upstreamReq) scope.currentUpstreamReq = null
          context.attempts = [
            ...context.attempts,
            { model: candidate, status, outcome: 'timeout' },
          ]
          freePool.markFailure(candidate, {
            status: null,
            cooldownMs: cooldownSeconds * 1000,
            message: MESSAGES.upstreamFirstByteTimeout,
          })
          sawTimeout = true
          continue
        }
        if (first.kind === 'error') {
          try {
            upstreamRes.destroy()
          } catch {}
          try {
            upstreamReq.destroy()
          } catch {}
          if (scope.currentUpstreamRes === upstreamRes) scope.currentUpstreamRes = null
          if (scope.currentUpstreamReq === upstreamReq) scope.currentUpstreamReq = null
          context.attempts = [
            ...context.attempts,
            { model: candidate, status, outcome: 'transient' },
          ]
          freePool.markFailure(candidate, {
            status: null,
            cooldownMs: 0,
            message: MESSAGES.upstreamClosedBeforeData,
          })
          lastUnreachableError = new Error(MESSAGES.upstreamClosedBeforeData)
          continue
        }
        freePool.markSuccess(candidate)
        context.attempts = [...context.attempts, { model: candidate, status, outcome: 'success' }]
        await streamAndRecord({
          res,
          scope,
          upstreamRes,
          upstreamReq,
          statusMessage: upstreamRes.statusMessage,
          extraHeaders: diagnosticHeaders(candidate, context.attempts.length),
          recordCall,
          initialChunks: first.kind === 'data' || first.kind === 'end' ? first.chunks : [],
          initialEnd: first.kind === 'end',
        })
        return
      }

      const classification = classifyFailure(status)
      if (!classification.retryable) {
        // Non-retryable statuses (for example 400) are relayed immediately.
        context.attempts = [...context.attempts, { model: candidate, status, outcome: 'relayed' }]
        await streamAndRecord({
          res,
          scope,
          upstreamRes,
          upstreamReq,
          statusMessage: upstreamRes.statusMessage,
          extraHeaders: diagnosticHeaders(candidate, context.attempts.length),
          recordCall,
        })
        return
      }

      // Retryable failure: consume the error body so a 403 caused by a region
      // block or missing training consent can be learned as a persistent
      // "unavailable" mark instead of an ordinary cooldown; then try the next
      // candidate.
      const cooldownMs = classification.cooldown
        ? Math.max(
            cooldownSeconds * 1000,
            retryAfterMs(upstreamRes.headers['retry-after'], readClock(now).getTime()),
          )
        : 0
      const buffered = await readErrorBody(upstreamRes)
      if (scope.currentUpstreamRes === upstreamRes) scope.currentUpstreamRes = null
      if (scope.currentUpstreamReq === upstreamReq) scope.currentUpstreamReq = null
      const unavailableReason = detectUnavailableReason(status, buffered.body)
      freePool.markFailure(candidate, {
        status,
        cooldownMs,
        ...(unavailableReason !== null ? { unavailableReason } : {}),
      })
      context.attempts = [
        ...context.attempts,
        {
          model: candidate,
          status,
          outcome:
            unavailableReason !== null
              ? 'unavailable'
              : classification.cooldown
                ? 'cooldown'
                : 'transient',
        },
      ]
      if (scope.clientAborted) {
        recordCall({
          status: 499,
          ok: false,
          error: { code: 'client_aborted', message: MESSAGES.clientAborted },
        })
        return
      }
      lastResponseFailure = {
        status,
        statusMessage: upstreamRes.statusMessage,
        headers: upstreamRes.headers,
        body: buffered.body,
        truncated: buffered.truncated,
        model: candidate,
      }
    }

    // Every candidate failed. If any retryable upstream response was received,
    // relay the last one (status, headers, buffered body); replies never start
    // after a stream was accepted, so this is still before any client bytes.
    if (lastResponseFailure !== null) {
      const failure = lastResponseFailure
      context.actualModel = failure.model
      const headers = copyResponseHeaders(failure.headers)
      headers['content-length'] = String(failure.body.length)
      if (failure.truncated) delete headers['content-encoding']
      Object.assign(headers, diagnosticHeaders(failure.model, context.attempts.length))
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        try {
          if (failure.statusMessage) {
            res.writeHead(failure.status, failure.statusMessage, headers)
          } else {
            res.writeHead(failure.status, headers)
          }
          res.end(failure.body)
        } catch {
          try {
            res.destroy()
          } catch {}
        }
      }
      if (scope.clientAborted) {
        recordCall({
          status: 499,
          ok: false,
          error: { code: 'client_aborted', message: MESSAGES.clientAborted },
        })
        return
      }
      const ok = failure.status >= 200 && failure.status < 300
      recordCall({
        status: failure.status,
        ok,
        ...(ok
          ? {}
          : {
              error: {
                code: 'upstream_error',
                message: `Upstream returned HTTP ${failure.status}`,
              },
            }),
      })
      return
    }

    // At least one candidate returned 2xx headers but then sent no response
    // output within the first-output silence timeout, and no relayable upstream error
    // response is available: surface a gateway timeout instead of waiting for
    // the client to disconnect.
    if (sawTimeout) {
      const attemptCount = context.attempts.length
      const message = MESSAGES.upstreamTimeout
      writeJsonResponse(
        res,
        504,
        errorBody('upstream_timeout', message),
        diagnosticHeaders(context.actualModel, attemptCount),
      )
      if (scope.clientAborted) {
        recordCall({
          status: 499,
          ok: false,
          error: { code: 'client_aborted', message: MESSAGES.clientAborted },
        })
        return
      }
      recordCall({
        status: 504,
        ok: false,
        error: { code: 'upstream_timeout', message },
      })
      return
    }

    // No upstream response was ever received: synthesize 502 with the attempt count.
    const attemptCount = context.attempts.length
    const message = `Upstream request failed after ${attemptCount} attempt${attemptCount === 1 ? '' : 's'}: ${errorMessage(lastUnreachableError)}`
    writeJsonResponse(
      res,
      502,
      errorBody('upstream_unreachable', message),
      diagnosticHeaders(context.actualModel, attemptCount),
    )
    recordCall({
      status: 502,
      ok: false,
      error: { code: 'upstream_unreachable', message },
    })
  }

  /**
   * Handle one authenticated gateway request: read the effective upstream
   * settings and keys, authenticate, recognize the route, and dispatch to the
   * normal/free generation paths or the transparent passthrough path.
   */
  async function handleGateway(req, res, incoming, perfStart) {
    const { pathname, search } = incoming

    // Effective upstream settings (and virtual keys/models) are re-read on
    // every request so dashboard changes apply without a restart.
    let config
    let upstream
    try {
      config = configStore.get()
      upstream = resolveUpstreamSettings(runtime, config)
    } catch {
      writeJsonResponse(res, 500, errorBody('config_unavailable', MESSAGES.configUnavailable))
      return
    }

    const credential = extractClientCredential(req.headers, incoming.searchParams)
    const identity = matchClientKey(credential.value, {
      normal: config?.keys?.normal,
      free: config?.keys?.free,
      legacyUpstream: upstream.apiKey,
    })
    if (identity === null) {
      writeJsonResponse(res, 401, errorBody('proxy_auth_failed', MESSAGES.proxyAuthFailed))
      return
    }
    const { mode, keySource } = identity
    if (mode !== 'legacy' && upstream.apiKey === null) {
      writeJsonResponse(res, 503, errorBody('upstream_key_missing', MESSAGES.upstreamKeyMissing))
      return
    }

    // Request-scoped abort state: a client disconnect aborts the current
    // upstream attempt so no further bytes or retries are sent.
    const scope = {
      clientAborted: false,
      clientClosed: false,
      serverClosing: false,
      streaming: false,
      abortController: new AbortController(),
      currentUpstreamReq: null,
      currentUpstreamRes: null,
      destroyUpstream() {
        try {
          this.currentUpstreamRes?.destroy()
        } catch {}
        try {
          this.currentUpstreamReq?.destroy()
        } catch {}
      },
    }
    const abortClient = () => {
      if (scope.clientAborted) return
      scope.clientAborted = true
      try {
        scope.abortController.abort()
      } catch {}
      scope.destroyUpstream()
    }
    const onClientClose = () => {
      if (res.writableEnded || scope.serverClosing) return
      if (scope.streaming) {
        scope.clientClosed = true
        return
      }
      abortClient()
    }
    res.on('close', onClientClose)
    res.on('error', () => {
      if (res.writableEnded || scope.serverClosing) return
      if (scope.streaming) {
        scope.clientClosed = true
        return
      }
      abortClient()
    })

    const context = {
      mode,
      keySource,
      protocol: 'passthrough',
      pathname,
      requestedModel: null,
      actualModel: null,
      stream: false,
      attempts: [],
    }
    let recorded = false
    let live = null
    const recordCall = (overrides = {}) => {
      if (recorded) return
      recorded = true
      if (live !== null) {
        finishActiveCall(live)
        live = null
      }
      const clock = readClock(now)
      const call = {
        ts: clock.toISOString(),
        mode: context.mode,
        keySource: context.keySource,
        protocol: context.protocol,
        pathname: context.pathname,
        requestedModel: context.requestedModel,
        actualModel: context.actualModel,
        stream: context.stream,
        status: null,
        ok: false,
        durationMs: Math.max(0, Math.round((performance.now() - perfStart) * 1000) / 1000),
        attempts: context.attempts,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        costUsd: null,
        billingSource: null,
        error: null,
        ...overrides,
      }
      try {
        callLog.record(call)
      } catch {
        // Call history is best-effort; never let it affect the response.
      }
    }

    // First pass: recognize generation/free eligibility without a parsed body.
    const firstRoute = recognizeRequest({
      method: req.method,
      pathname,
      search,
      bodyJson: null,
    })
    context.protocol = firstRoute.protocol
    context.requestedModel =
      firstRoute.modelLocation === 'path' ? firstRoute.requestedModel : null
    if (firstRoute.generation) {
      live = beginActiveCall({ mode, keySource, context })
      scope.live = live
      res.once('close', () => finishActiveCall(live))
    }

    if (mode === 'legacy' || !firstRoute.generation) {
      if (mode === 'free' && isOpenAiModelListRequest({ method: req.method, pathname })) {
        writeJsonResponse(res, 200, buildFreeModelList({ config, catalog, freePool, now }))
        return
      }
      if (mode === 'free' && !firstRoute.freeKeyAllowed) {
        // Rejected before upstream routing: not recorded.
        writeJsonResponse(
          res,
          403,
          errorBody('free_mode_unsupported_endpoint', MESSAGES.freeUnsupported),
        )
        return
      }
      if (mode === 'legacy' && firstRoute.generation) {
        // Legacy direct-upstream-key clients bypass model policy and stream
        // through unchanged, matching the previous proxy's behavior.
        context.protocol = firstRoute.protocol
        context.stream = firstRoute.protocol === 'gemini' && isGeminiStreamPath(pathname)
      } else {
        context.protocol = 'passthrough'
      }
      await passthroughRequest({ req, res, incoming, upstream, scope, context, recordCall })
      return
    }

    // Model-aware generation (normal or free virtual key): buffer, parse, and
    // re-recognize to extract the requested model for JSON-body protocols.
    const bodyResult = await readRequestBody(
      req,
      resolveMaxBodyBytes(runtime?.maxBodyBytes),
      scope.abortController.signal,
    )
    if (scope.clientAborted || bodyResult.reason === 'aborted') {
      recordCall({
        status: 499,
        ok: false,
        error: { code: 'client_aborted', message: MESSAGES.clientAborted },
      })
      return
    }
    if (!bodyResult.ok) {
      if (bodyResult.reason === 'too_large') {
        // Drain the rest of the request so the connection can be reused, while
        // responding immediately with 413.
        writeJsonResponse(res, 413, errorBody('request_too_large', MESSAGES.requestTooLarge))
        try {
          req.resume()
        } catch {}
        recordCall({
          status: 413,
          ok: false,
          error: { code: 'request_too_large', message: MESSAGES.requestTooLarge },
        })
        return
      }
      recordCall({
        status: 499,
        ok: false,
        error: { code: 'client_aborted', message: MESSAGES.clientAborted },
      })
      return
    }

    const bodyBytes = bodyResult.bytes
    let bodyJson
    try {
      bodyJson = JSON.parse(stripBom(bodyBytes.toString('utf8')))
    } catch {
      writeJsonResponse(res, 400, errorBody('invalid_json', MESSAGES.invalidJson))
      recordCall({
        status: 400,
        ok: false,
        error: { code: 'invalid_json', message: MESSAGES.invalidJson },
      })
      return
    }
    if (!isPlainObject(bodyJson)) {
      // Non-object JSON bodies are rejected before model planning so they
      // cannot bypass the model policy.
      writeJsonResponse(res, 400, errorBody('invalid_request_body', MESSAGES.invalidRequestBody))
      recordCall({
        status: 400,
        ok: false,
        error: { code: 'invalid_request_body', message: MESSAGES.invalidRequestBody },
      })
      return
    }

    const route = recognizeRequest({
      method: req.method,
      pathname,
      search,
      bodyJson,
    })
    context.protocol = route.protocol
    context.requestedModel = route.requestedModel
    context.stream = isStreamRequest(route, bodyJson)

    if (mode === 'normal') {
      await handleNormalGeneration({
        req,
        res,
        upstream,
        config,
        route,
        bodyBytes,
        bodyJson,
        scope,
        context,
        recordCall,
      })
      return
    }
    await handleFreeGeneration({
      req,
      res,
      upstream,
      config,
      route,
      bodyBytes,
      bodyJson,
      scope,
      context,
      recordCall,
    })
  }

  async function handleRequest(req, res) {
    const perfStart = performance.now()
    // Safety net: once a body reader or pipe handler detaches its listeners,
    // late socket errors must be swallowed rather than crash the process.
    req.on('error', () => {})
    res.on('error', () => {})
    let incoming
    try {
      incoming = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      writeJsonResponse(
        res,
        400,
        errorBody('malformed_request_target', MESSAGES.malformedRequestTarget),
        { connection: 'close' },
      )
      return
    }

    if (isAdminPath(incoming.pathname)) {
      // Admin routes are dispatched before gateway auth and call logging. The
      // admin API performs its own loopback/Host/CSRF/Origin checks and returns
      // `true` for every `/admin*` request; the 404 below is only a fallback
      // when no admin HTML path was configured.
      if (adminApi !== null && (await adminApi.handle(req, res, incoming))) return
      writeJsonResponse(res, 404, errorBody('not_found', MESSAGES.adminNotFound))
      return
    }

    activeRequests += 1
    let released = false
    const release = () => {
      if (released) return
      released = true
      activeRequests -= 1
    }
    res.on('close', release)

    try {
      await handleGateway(req, res, incoming, perfStart)
    } catch {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        writeJsonResponse(res, 500, errorBody('internal_error', MESSAGES.internalError))
      } else {
        try {
          res.destroy()
        } catch {}
      }
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      try {
        res.destroy()
      } catch {}
    })
  })

  server.on('upgrade', (req, socket) => {
    socket.on('error', () => {})
    socket.end(
      'HTTP/1.1 501 Not Implemented\r\n'
        + 'Connection: close\r\n'
        + 'Content-Length: 0\r\n\r\n',
    )
  })

  // Live runtime info closure for diagnostics and tests.
  server.getRuntimeInfo = getRuntimeInfo
  server.on('close', () => {
    adminApi?.close?.()
  })

  return server
}
