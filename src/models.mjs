import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'

import { writeFileAtomic } from './atomic-file.mjs'
import { resolveUpstreamSettings } from './config.mjs'

const CACHE_FILE_MODE = 0o600
const DEFAULT_TIMEOUT_MS = 15_000
const VISIBLE_ASCII = /^[\x21-\x7E]+$/

const INVALID_URL_MESSAGE = 'Invalid upstream base URL'
const INVALID_KEY_MESSAGE = 'Invalid upstream API key'
const FETCH_FAILED_MESSAGE = 'Upstream request failed'
const TIMEOUT_MESSAGE = 'Upstream request timed out'
const INVALID_JSON_MESSAGE = 'Upstream returned invalid JSON'
const INVALID_LIST_MESSAGE = 'Upstream returned an invalid model list'
const CACHE_READ_MESSAGE = 'Unable to read model catalog cache'
const CACHE_INVALID_MESSAGE = 'Invalid model catalog cache'
const CACHE_WRITE_MESSAGE = 'Unable to persist model catalog cache'

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function trimmedId(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * A sanitized request/payload failure. `message` is always a fixed string that
 * never contains a URL, API key, or upstream response body; `status` carries
 * the upstream HTTP status when one was received.
 */
class CatalogRequestError extends Error {
  constructor(message, { status = null } = {}) {
    super(message)
    this.name = 'CatalogRequestError'
    this.status = status
  }
}

function readRawPrices(raw) {
  const text =
    isPlainObject(raw?.cost) && isPlainObject(raw.cost.text) ? raw.cost.text : null
  return {
    inputCost: finiteNumber(text?.input?.price),
    outputCost: finiteNumber(text?.output?.price),
  }
}

/**
 * Keep the upstream `go.monthly_usage` map as a plain object of finite,
 * non-negative plan amounts (`go`, `go-plus`, `go-teams`, ...). Anything else
 * normalizes to null so a malformed payload cannot leak into the cache.
 */
function normalizeMonthlyUsage(value) {
  if (!isPlainObject(value)) return null
  const usage = {}
  for (const [rawKey, amount] of Object.entries(value)) {
    const key = rawKey.trim()
    if (key === '' || key.length > 64) continue
    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
      usage[key] = amount
    }
  }
  return Object.keys(usage).length > 0 ? usage : null
}

/**
 * Free chat models are the discovery source for the free queue:
 * `type === "chat"` with both input and output text price exactly `0`.
 * Accepts either a normalized model or a raw `/v1/models` entry.
 */
export function isFreeChatModel(model) {
  if (!isPlainObject(model) || model.type !== 'chat') return false
  if (typeof model.free === 'boolean') return model.free
  if (hasOwn(model, 'inputCost') || hasOwn(model, 'outputCost')) {
    return model.inputCost === 0 && model.outputCost === 0
  }
  const { inputCost, outputCost } = readRawPrices(model)
  return inputCost === 0 && outputCost === 0
}

/**
 * Map one raw `/v1/models` entry to the normalized catalog subset stored in
 * `data/models.json`. Throws only for entries without an object shape and a
 * non-empty string id; `normalizeCatalog` skips those.
 */
export function normalizeModel(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('normalizeModel requires a model object')
  }
  const id = trimmedId(raw.id)
  if (id === '') {
    throw new TypeError('normalizeModel requires a non-empty string id')
  }

  const type =
    typeof raw.type === 'string' && raw.type.trim() !== '' ? raw.type : 'unknown'
  const name =
    typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name : id
  const limit = isPlainObject(raw.limit) ? raw.limit : {}
  const go = isPlainObject(raw.go) ? raw.go : {}
  const { inputCost, outputCost } = readRawPrices(raw)

  return {
    id,
    name,
    type,
    free: type === 'chat' && inputCost === 0 && outputCost === 0,
    featured: go.featured === true,
    training: go.training === true,
    zdr: go.zdr === true,
    limitedRegions: go.limited_regions === true,
    monthlyUsage: normalizeMonthlyUsage(go.monthly_usage),
    contextLimit: finiteNumber(limit.context),
    outputLimit: finiteNumber(limit.output),
    inputCost,
    outputCost,
  }
}

/**
 * Normalize a `/v1/models` response payload. Accepts the OpenAI-style
 * `{ data: [...] }` list (or a bare array) and silently skips malformed or
 * duplicate entries so a partially bad payload cannot crash the gateway.
 */
export function normalizeCatalog(rawPayload) {
  let entries
  if (Array.isArray(rawPayload)) {
    entries = rawPayload
  } else if (isPlainObject(rawPayload) && Array.isArray(rawPayload.data)) {
    entries = rawPayload.data
  } else {
    return []
  }

  const models = []
  const seen = new Set()
  for (const raw of entries) {
    if (!isPlainObject(raw)) continue
    const id = trimmedId(raw.id)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    models.push(normalizeModel(raw))
  }
  return models
}

/**
 * Merge saved free-model config with the currently discovered free models:
 * keep saved entries in their saved order, drop entries that are no longer
 * free chat models, and append newly discovered free ids (`enabled: true`) in
 * catalog order. Manual order is the rank source.
 */
export function mergeFreeModels(configuredFree, catalog) {
  const available = []
  const availableIds = new Set()
  for (const model of Array.isArray(catalog) ? catalog : []) {
    if (!isPlainObject(model)) continue
    const id = trimmedId(model.id)
    if (id === '' || availableIds.has(id) || !isFreeChatModel(model)) continue
    availableIds.add(id)
    available.push(id)
  }

  const merged = []
  const emitted = new Set()
  for (const entry of Array.isArray(configuredFree) ? configuredFree : []) {
    if (!isPlainObject(entry)) continue
    const id = trimmedId(entry.id)
    if (id === '' || emitted.has(id) || !availableIds.has(id)) continue
    emitted.add(id)
    merged.push({ id, enabled: entry.enabled !== false })
  }
  for (const id of available) {
    if (emitted.has(id)) continue
    emitted.add(id)
    merged.push({ id, enabled: true })
  }
  return merged
}

/**
 * Reconcile saved model settings with a catalog:
 * - `normalEnabled` keeps only catalog chat model ids (order preserved, no
 *   duplicates);
 * - `normalDefault` stays when it is one of the kept enabled ids, otherwise
 *   falls back to the first enabled id, or `null` when none remain;
 * - `freeModels` is merged in saved order with newly discovered free models.
 *
 * An empty normal configuration is a valid user choice and is never seeded
 * from the catalog.
 */
export function reconcileModelsWithCatalog(modelsConfig, catalog) {
  const config = isPlainObject(modelsConfig) ? modelsConfig : {}
  const catalogModels = Array.isArray(catalog) ? catalog.filter(isPlainObject) : []

  const chatIds = new Set()
  for (const model of catalogModels) {
    const id = trimmedId(model.id)
    if (id !== '' && model.type === 'chat') chatIds.add(id)
  }

  const normalEnabled = []
  const enabledIds = new Set()
  for (const rawId of Array.isArray(config.normalEnabled) ? config.normalEnabled : []) {
    const id = trimmedId(rawId)
    if (id === '' || enabledIds.has(id) || !chatIds.has(id)) continue
    enabledIds.add(id)
    normalEnabled.push(id)
  }

  const requestedDefault = trimmedId(config.normalDefault)
  let normalDefault = null
  if (requestedDefault !== '' && enabledIds.has(requestedDefault)) {
    normalDefault = requestedDefault
  } else if (normalEnabled.length > 0) {
    normalDefault = normalEnabled[0]
  }

  return {
    normalDefault,
    normalEnabled,
    freeModels: mergeFreeModels(config.freeModels, catalogModels),
  }
}

/**
 * Keep the previously known catalog order when a refresh returns the exact
 * same set of model IDs (even if upstream changed the ordering). When models
 * are added or removed the list has genuinely updated, so the fresh upstream
 * order is used. The model objects themselves always come from the fresh
 * response, so metadata updates still apply.
 */
function preserveCatalogOrder(previousModels, fetchedModels) {
  const previous = Array.isArray(previousModels) ? previousModels : []
  const fetched = Array.isArray(fetchedModels) ? fetchedModels : []
  if (previous.length === 0 || previous.length !== fetched.length) return fetched
  const fetchedById = new Map()
  for (const model of fetched) {
    if (!model || typeof model.id !== 'string' || fetchedById.has(model.id)) return fetched
    fetchedById.set(model.id, model)
  }
  const ordered = []
  const seen = new Set()
  for (const model of previous) {
    if (!model || typeof model.id !== 'string' || seen.has(model.id)) return fetched
    const next = fetchedById.get(model.id)
    if (next === undefined) return fetched
    seen.add(model.id)
    ordered.push(next)
  }
  return ordered.length === fetched.length ? ordered : fetched
}

function timestamp(now) {
  try {
    const value = now()
    const date = value instanceof Date ? value : new Date(value)
    const iso = date.toISOString()
    if (typeof iso === 'string' && iso !== '') return iso
  } catch {
    // A broken injected clock must not take the catalog service down.
  }
  return new Date().toISOString()
}

/**
 * Resolve `${baseUrl}v1/models`; a missing trailing slash is added so the
 * path prefix of a base URL is preserved. Only http(s) URLs are accepted, and
 * the raw value is never echoed in errors.
 */
function resolveModelsUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw new CatalogRequestError(INVALID_URL_MESSAGE)
  }
  const text = baseUrl.trim()
  let url
  try {
    url = new URL('v1/models', text.endsWith('/') ? text : `${text}/`)
  } catch {
    throw new CatalogRequestError(INVALID_URL_MESSAGE)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CatalogRequestError(INVALID_URL_MESSAGE)
  }
  return url
}

function resolveApiKey(apiKey) {
  if (apiKey === undefined || apiKey === null) return null
  if (typeof apiKey !== 'string') throw new CatalogRequestError(INVALID_KEY_MESSAGE)
  const text = apiKey.trim()
  if (text === '') return null
  if (!VISIBLE_ASCII.test(text)) throw new CatalogRequestError(INVALID_KEY_MESSAGE)
  return text
}

/**
 * Fetch and normalize the upstream model list. Throws CatalogRequestError
 * with a sanitized message for every failure (invalid input, network error,
 * timeout, non-2xx status, invalid JSON, or an unexpected payload shape).
 */
async function fetchModels({ baseUrl, apiKey, fetchImpl, timeoutMs }) {
  const url = resolveModelsUrl(baseUrl)
  const key = resolveApiKey(apiKey)
  const headers = { accept: 'application/json' }
  if (key !== null) headers.authorization = `Bearer ${key}`

  const controller = new AbortController()
  let timer = null
  let timedOut = false
  const timeoutError = new CatalogRequestError(TIMEOUT_MESSAGE)
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      try {
        controller.abort()
      } catch {
        // Abort is best-effort; the race below still settles the request.
      }
      reject(timeoutError)
    }, timeoutMs)
  })

  const work = (async () => {
    let response
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      })
    } catch {
      if (timedOut) throw timeoutError
      throw new CatalogRequestError(FETCH_FAILED_MESSAGE)
    }

    const status =
      typeof response?.status === 'number' && Number.isInteger(response.status)
        ? response.status
        : null
    const ok =
      response?.ok === true
      || (response?.ok === undefined && status !== null && status >= 200 && status < 300)
    if (!ok) {
      // Discard the error body without reading it; failure bodies are never
      // surfaced or stored.
      try {
        const cancellation = response?.body?.cancel?.()
        if (cancellation && typeof cancellation.catch === 'function') {
          cancellation.catch(() => {})
        }
      } catch {
        // Ignore body cancellation problems on error responses.
      }
      if (status === null) throw new CatalogRequestError(FETCH_FAILED_MESSAGE)
      throw new CatalogRequestError(`Upstream returned HTTP ${status}`, { status })
    }

    let payload
    try {
      payload = await response.json()
    } catch {
      if (timedOut) throw timeoutError
      throw new CatalogRequestError(INVALID_JSON_MESSAGE, { status })
    }

    const validShape =
      Array.isArray(payload)
      || (isPlainObject(payload) && Array.isArray(payload.data))
    if (!validShape) {
      throw new CatalogRequestError(INVALID_LIST_MESSAGE, { status })
    }

    return { status: status ?? 200, models: normalizeCatalog(payload) }
  })()

  try {
    return await Promise.race([work, timeoutPromise])
  } finally {
    clearTimeout(timer)
  }
}

function persistCache(cacheFile, { fetchedAt, models }) {
  const text = `${JSON.stringify({ fetchedAt, models }, null, 2)}\n`
  writeFileAtomic(cacheFile, text, { mode: CACHE_FILE_MODE })
}

function coerceCachedModel(entry) {
  if (!isPlainObject(entry)) return null
  const id = trimmedId(entry.id)
  if (id === '') return null
  const type =
    typeof entry.type === 'string' && entry.type.trim() !== '' ? entry.type : 'unknown'
  const name =
    typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : id
  return {
    id,
    name,
    type,
    free: entry.free === true && type === 'chat',
    featured: entry.featured === true,
    training: entry.training === true,
    zdr: entry.zdr === true,
    limitedRegions: entry.limitedRegions === true,
    monthlyUsage: normalizeMonthlyUsage(entry.monthlyUsage),
    contextLimit: finiteNumber(entry.contextLimit),
    outputLimit: finiteNumber(entry.outputLimit),
    inputCost: finiteNumber(entry.inputCost),
    outputCost: finiteNumber(entry.outputCost),
  }
}

function coerceCachedModels(entries) {
  const models = []
  const seen = new Set()
  for (const entry of entries) {
    const model = coerceCachedModel(entry)
    if (model === null || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

/**
 * Model catalog service. Holds the last successfully fetched normalized
 * catalog in memory and in `cacheFile` (`{ fetchedAt, models }`), and surfaces
 * the latest refresh failure as a non-fatal `error` without discarding the
 * cached models. `probe` performs a read-only reachability check and never
 * touches the cache or the in-memory snapshot.
 */
export function createCatalogService({
  cacheFile,
  fetchImpl = fetch,
  now = () => new Date(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof cacheFile !== 'string' || cacheFile.trim() === '') {
    throw new TypeError('createCatalogService requires a non-empty cacheFile')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createCatalogService requires fetchImpl to be a function')
  }
  if (typeof now !== 'function') {
    throw new TypeError('createCatalogService requires now to be a function')
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('createCatalogService requires timeoutMs to be a positive number')
  }

  let state = { fetchedAt: null, models: [], error: null }

  function snapshot() {
    return structuredClone({
      fetchedAt: state.fetchedAt,
      models: state.models,
      error: state.error,
    })
  }

  /**
   * Read the cache file into memory. Missing caches yield an empty state;
   * corrupt or unreadable caches are reported as a sanitized error and never
   * throw or rewrite the file.
   */
  function load() {
    let text
    try {
      text = readFileSync(cacheFile, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        state = { fetchedAt: null, models: [], error: null }
      } else {
        state = {
          fetchedAt: null,
          models: [],
          error: { message: CACHE_READ_MESSAGE, at: timestamp(now) },
        }
      }
      return snapshot()
    }

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.models)) {
      state = {
        fetchedAt: null,
        models: [],
        error: { message: CACHE_INVALID_MESSAGE, at: timestamp(now) },
      }
      return snapshot()
    }

    const fetchedAt =
      typeof parsed.fetchedAt === 'string' && parsed.fetchedAt.trim() !== ''
        ? parsed.fetchedAt
        : null
    state = {
      fetchedAt,
      models: coerceCachedModels(parsed.models),
      error: null,
    }
    return snapshot()
  }

  /**
   * Fetch `${baseUrl}v1/models` and persist the normalized catalog. Never
   * throws: fetch/payload failures keep the previous models and `fetchedAt`
   * and record `error`; a cache write failure keeps the freshly fetched
   * catalog in memory and records `error`.
   */
  async function refresh({ baseUrl, apiKey } = {}) {
    try {
      const { models } = await fetchModels({ baseUrl, apiKey, fetchImpl, timeoutMs })
      const orderedModels = preserveCatalogOrder(state.models, models)
      const at = timestamp(now)
      let error = null
      try {
        persistCache(cacheFile, { fetchedAt: at, models: orderedModels })
      } catch {
        error = { message: CACHE_WRITE_MESSAGE, at }
      }
      state = { fetchedAt: at, models: orderedModels, error }
      return snapshot()
    } catch (error) {
      const at = timestamp(now)
      const message =
        error instanceof CatalogRequestError ? error.message : FETCH_FAILED_MESSAGE
      state = {
        fetchedAt: state.fetchedAt,
        models: state.models,
        error: { message, at },
      }
      return snapshot()
    }
  }

  /**
   * Read-only upstream connectivity check for the dashboard. Never throws,
   * never writes the cache, and leaves the snapshot and error state alone.
   */
  async function probe({ baseUrl, apiKey } = {}) {
    const startedAt = performance.now()
    const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt))
    try {
      const { status, models } = await fetchModels({
        baseUrl,
        apiKey,
        fetchImpl,
        timeoutMs,
      })
      return {
        reachable: true,
        status,
        latencyMs: elapsed(),
        modelCount: models.length,
        message: null,
      }
    } catch (error) {
      const known = error instanceof CatalogRequestError
      return {
        reachable: false,
        status: known ? error.status ?? null : null,
        latencyMs: elapsed(),
        modelCount: 0,
        message: known ? error.message : FETCH_FAILED_MESSAGE,
      }
    }
  }

  // Load any existing cache eagerly; snapshot() reflects it immediately.
  load()

  return { snapshot, load, refresh, probe }
}

/**
 * Refresh the catalog using the effective upstream settings (env > saved >
 * default) and reconcile the saved model configuration against the resulting
 * catalog whenever models exist. Never seeds an empty normal config; a
 * refresh failure is reported on the returned snapshot without throwing.
 *
 * When a notice store is supplied, each successful catalog is also observed
 * for newly discovered free chat models (the first one seeds a silent
 * baseline). Notice-store failures never fail the refresh.
 */
export async function refreshCatalogForConfig({ runtime, configStore, catalog, noticeStore } = {}) {
  const { baseUrl, apiKey } = resolveUpstreamSettings(runtime, configStore.get())
  const snapshot = await catalog.refresh({ baseUrl, apiKey })
  if (!Array.isArray(snapshot?.models) || snapshot.models.length === 0) {
    return snapshot
  }

  const current = configStore.get()
  const currentModels = isPlainObject(current.models) ? current.models : {}
  const reconciled = reconcileModelsWithCatalog(currentModels, snapshot.models)
  const unchanged =
    currentModels.normalDefault === reconciled.normalDefault
    && JSON.stringify(currentModels.normalEnabled ?? null)
      === JSON.stringify(reconciled.normalEnabled)
    && JSON.stringify(currentModels.freeModels ?? null)
      === JSON.stringify(reconciled.freeModels)
  if (!unchanged) {
    configStore.update((draft) => {
      draft.models.normalDefault = reconciled.normalDefault
      draft.models.normalEnabled = reconciled.normalEnabled
      draft.models.freeModels = reconciled.freeModels
    })
  }
  if (noticeStore && typeof noticeStore.observe === 'function') {
    const freeIds = []
    const seenIds = new Set()
    for (const model of snapshot.models) {
      if (!isFreeChatModel(model)) continue
      const id = trimmedId(model.id)
      if (id === '' || seenIds.has(id)) continue
      seenIds.add(id)
      freeIds.push(id)
    }
    try {
      noticeStore.observe(freeIds)
    } catch {
      // Discovery notices are best-effort; catalog/config refresh already succeeded.
    }
  }
  return snapshot
}
