/**
 * Persistent call history and statistics for the OpenCode Go gateway.
 *
 * `createCallLog` keeps every recorded call in memory and appends each one as
 * a JSONL line; there is no retention cap by default, so recent 24h statistics
 * cover the complete history. Optional `maxRecords` / `maxBytes` bounds remain
 * available for embedders and tests: when set, only the newest `maxRecords`
 * are kept and the file is atomically rewritten from the in-memory list once
 * it grows beyond `maxBytes`. Call history is diagnostic and best-effort:
 * malformed JSONL lines are skipped on load, and disk I/O failures never throw
 * into request handling (the in-memory list is still updated).
 *
 * Records are normalized to the documented call shape. Unknown fields are
 * dropped (so request/response bodies and headers can never be persisted),
 * `pathname` query strings/fragments are stripped, `error` is bounded to 300
 * characters, and oversized strings are truncated. No logging is performed
 * here and no request data beyond the whitelisted call metadata is retained.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { writeFileAtomic } from './atomic-file.mjs'

const DEFAULT_MAX_RECORDS = Infinity
const DEFAULT_MAX_BYTES = Infinity
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 200
const CALL_FILE_MODE = 0o600

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const CHINA_OFFSET_MS = 8 * HOUR_MS
const HOURLY_BUCKETS = 24
const DAILY_BUCKETS = 7
const TOP_MODEL_LIMIT = 5
const RECENT_ERROR_LIMIT = 5

const MAX_ID_LENGTH = 128
const MAX_LABEL_LENGTH = 64
const MAX_MODEL_LENGTH = 512
const MAX_PATHNAME_LENGTH = 2048
const MAX_ERROR_LENGTH = 300
const MAX_BILLING_SOURCE_LENGTH = 64
const DEFAULT_LEDGER_FILE = 'token-usage.json'
const LEDGER_VERSION = 1

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function truncate(text, maxLength) {
  return text.length > maxLength ? text.slice(0, maxLength) : text
}

function boundedString(value, maxLength) {
  return typeof value === 'string' && value !== '' ? truncate(value, maxLength) : null
}

function normalizeBillingSource(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  return truncate(trimmed, MAX_BILLING_SOURCE_LENGTH)
}

function normalizeToken(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value === 0
      ? 0
      : value
    : null
}

function normalizeNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value === 0
      ? 0
      : value
    : null
}

function normalizeError(value) {
  if (typeof value === 'string') {
    if (value.trim() === '') return null
    return truncate(value, MAX_ERROR_LENGTH)
  }
  if (isPlainObject(value)) {
    const code = typeof value.code === 'string' && value.code.trim() !== '' ? value.code : null
    const message =
      typeof value.message === 'string' && value.message.trim() !== '' ? value.message : null
    if (code !== null && message !== null) {
      return truncate(`${code}: ${message}`, MAX_ERROR_LENGTH)
    }
    if (message !== null) return truncate(message, MAX_ERROR_LENGTH)
    if (code !== null) return truncate(code, MAX_ERROR_LENGTH)
  }
  return null
}

function normalizePathname(value) {
  if (typeof value !== 'string' || value === '') return null
  let end = value.length
  const queryIndex = value.indexOf('?')
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex
  const fragmentIndex = value.indexOf('#')
  if (fragmentIndex !== -1 && fragmentIndex < end) end = fragmentIndex
  const clean = value.slice(0, end)
  if (clean === '') return null
  return truncate(clean, MAX_PATHNAME_LENGTH)
}

function normalizeAttempts(value) {
  if (!Array.isArray(value)) return []
  const attempts = []
  for (const entry of value) {
    if (!isPlainObject(entry)) continue
    attempts.push({
      model: boundedString(entry.model, MAX_MODEL_LENGTH),
      status: normalizeToken(entry.status),
      outcome: boundedString(entry.outcome, MAX_LABEL_LENGTH),
    })
  }
  return attempts
}

/**
 * Convert a timestamp-like value (Date, epoch milliseconds, or date string) to
 * an ISO-8601 UTC string. Returns `null` when the value is not a usable time.
 */
function toIsoTimestamp(value) {
  let milliseconds
  if (value instanceof Date) {
    milliseconds = value.getTime()
  } else if (typeof value === 'number') {
    milliseconds = value
  } else if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    milliseconds = Date.parse(trimmed)
  } else {
    return null
  }
  if (!Number.isFinite(milliseconds)) return null
  const date = new Date(milliseconds)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

function coerceDate(value) {
  if (value instanceof Date) {
    if (!Number.isNaN(value.getTime())) return value
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return date
  } else if (typeof value === 'string') {
    const iso = toIsoTimestamp(value)
    if (iso !== null) return new Date(iso)
  }
  return new Date()
}

function readClock(now) {
  try {
    return coerceDate(now())
  } catch {
    return new Date()
  }
}

/**
 * Normalize a call object into the documented call record shape. `tsIso` is
 * the already-validated timestamp string.
 */
function buildRecord(raw, tsIso) {
  return {
    id:
      typeof raw.id === 'string' && raw.id.trim() !== ''
        ? truncate(raw.id, MAX_ID_LENGTH)
        : randomUUID(),
    ts: tsIso,
    mode: boundedString(raw.mode, MAX_LABEL_LENGTH),
    keySource: boundedString(raw.keySource, MAX_LABEL_LENGTH),
    protocol: boundedString(raw.protocol, MAX_LABEL_LENGTH),
    pathname: normalizePathname(raw.pathname),
    requestedModel: boundedString(raw.requestedModel, MAX_MODEL_LENGTH),
    actualModel: boundedString(raw.actualModel, MAX_MODEL_LENGTH),
    stream: raw.stream === true,
    status: normalizeToken(raw.status),
    ok: raw.ok === true,
    durationMs: normalizeNonNegativeNumber(raw.durationMs),
    attempts: normalizeAttempts(raw.attempts),
    inputTokens: normalizeToken(raw.inputTokens),
    outputTokens: normalizeToken(raw.outputTokens),
    totalTokens: normalizeToken(raw.totalTokens),
    cacheReadTokens: normalizeToken(raw.cacheReadTokens),
    cacheWriteTokens: normalizeToken(raw.cacheWriteTokens),
    costUsd: normalizeNonNegativeNumber(raw.costUsd),
    billingSource: normalizeBillingSource(raw.billingSource),
    error: normalizeError(raw.error),
  }
}

function cloneRecord(record) {
  return {
    ...record,
    attempts: record.attempts.map((attempt) => ({ ...attempt })),
  }
}

/**
 * Parse JSONL text into normalized, valid call records in file order (oldest
 * first). Invalid JSON, non-object values, and objects without a usable `ts`
 * are treated as malformed lines and skipped.
 */
function parseRecords(text) {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const records = []
  for (const rawLine of withoutBom.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() === '') continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!isPlainObject(parsed)) continue
    const tsIso = toIsoTimestamp(parsed.ts)
    if (tsIso === null) continue
    records.push(buildRecord(parsed, tsIso))
  }
  return records
}

function loadRecords(filePath, maxRecords) {
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    // Missing or unreadable history starts empty; call logging is best-effort.
    return []
  }
  const parsed = parseRecords(text)
  return parsed.length > maxRecords ? parsed.slice(parsed.length - maxRecords) : parsed
}

function serializeRecords(records) {
  if (records.length === 0) return ''
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
}

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
  }
  return null
}

function clampLimit(value) {
  const numeric = toFiniteNumber(value)
  if (numeric === null) return DEFAULT_LIST_LIMIT
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(numeric)))
}

function clampOffset(value) {
  const numeric = toFiniteNumber(value)
  if (numeric === null) return 0
  return Math.max(0, Math.trunc(numeric))
}

function matchesFilters(record, mode, status, query) {
  if (mode !== undefined && mode !== null && mode !== '') {
    if (record.mode !== mode) return false
  }
  if (status !== undefined && status !== null && status !== '') {
    if (status === 'success') {
      if (record.ok !== true) return false
    } else if (status === 'error') {
      if (record.ok === true) return false
    } else {
      return false
    }
  }
  if (query !== '') {
    const fields = [record.requestedModel, record.actualModel, record.pathname]
    let matched = false
    for (const field of fields) {
      if (typeof field === 'string' && field.toLowerCase().includes(query)) {
        matched = true
        break
      }
    }
    if (!matched) return false
  }
  return true
}

function numericOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function countOrZero(value) {
  return Math.max(0, Math.trunc(numericOrZero(value)))
}

function emptyUsageBucket() {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheInputTokens: 0,
    cacheCalls: 0,
  }
}

function createUsageLedger() {
  return { free: emptyUsageBucket(), paid: emptyUsageBucket(), models: [] }
}

/**
 * Free-key calls (`mode === 'free'`) count as free usage; normal-key and
 * legacy direct-upstream calls count as paid usage. Token totals come only
 * from recorded upstream usage metadata (missing values count as zero).
 */
function usageCategory(mode) {
  return mode === 'free' ? 'free' : 'paid'
}

function addRecordToUsageLedger(ledger, record) {
  const category = usageCategory(record?.mode)
  const bucket = ledger[category]
  const inputTokens = numericOrZero(record?.inputTokens)
  const outputTokens = numericOrZero(record?.outputTokens)
  const totalTokens = numericOrZero(record?.totalTokens)
  const cacheReadTokens = numericOrZero(record?.cacheReadTokens)
  const cacheWriteTokens = numericOrZero(record?.cacheWriteTokens)
  const hasCacheInfo =
    typeof record?.cacheReadTokens === 'number' || typeof record?.cacheWriteTokens === 'number'
  bucket.calls += 1
  bucket.inputTokens += inputTokens
  bucket.outputTokens += outputTokens
  bucket.totalTokens += totalTokens
  bucket.cacheReadTokens += cacheReadTokens
  bucket.cacheWriteTokens += cacheWriteTokens
  if (hasCacheInfo) {
    bucket.cacheCalls += 1
    bucket.cacheInputTokens += inputTokens
  }

  const model =
    typeof record?.actualModel === 'string' && record.actualModel !== '' ? record.actualModel : null
  let entry = ledger.models.find((item) => item.mode === category && item.model === model)
  if (entry === undefined) {
    entry = {
      model,
      mode: category,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheInputTokens: 0,
      cacheCalls: 0,
    }
    ledger.models.push(entry)
  }
  entry.calls += 1
  entry.inputTokens += inputTokens
  entry.outputTokens += outputTokens
  entry.totalTokens += totalTokens
  entry.cacheReadTokens += cacheReadTokens
  entry.cacheWriteTokens += cacheWriteTokens
  if (hasCacheInfo) {
    entry.cacheCalls += 1
    entry.cacheInputTokens += inputTokens
  }
}

function cloneUsageBucket(bucket) {
  return {
    calls: bucket.calls,
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    totalTokens: bucket.totalTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    cacheWriteTokens: bucket.cacheWriteTokens,
    cacheInputTokens: bucket.cacheInputTokens,
    cacheCalls: bucket.cacheCalls,
  }
}

function cloneUsageModel(entry) {
  return {
    model: entry.model,
    mode: entry.mode,
    calls: entry.calls,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    totalTokens: entry.totalTokens,
    cacheReadTokens: entry.cacheReadTokens,
    cacheWriteTokens: entry.cacheWriteTokens,
    cacheInputTokens: entry.cacheInputTokens,
    cacheCalls: entry.cacheCalls,
  }
}

function compareUsageModels(left, right) {
  if (right.totalTokens !== left.totalTokens) return right.totalTokens - left.totalTokens
  if (right.calls !== left.calls) return right.calls - left.calls
  if (left.model === null && right.model !== null) return 1
  if (right.model === null && left.model !== null) return -1
  if (left.model !== right.model) return left.model < right.model ? -1 : 1
  if (left.mode !== right.mode) return left.mode === 'free' ? -1 : 1
  return 0
}

function normalizeUsageLedger(value) {
  if (!isPlainObject(value) || value.version !== LEDGER_VERSION) return null
  if (!isPlainObject(value.free) || !isPlainObject(value.paid) || !Array.isArray(value.byModel)) {
    return null
  }
  const ledger = createUsageLedger()
  const readBucket = (raw, target) => {
    target.calls = countOrZero(raw.calls)
    target.inputTokens = numericOrZero(raw.inputTokens)
    target.outputTokens = numericOrZero(raw.outputTokens)
    target.totalTokens = numericOrZero(raw.totalTokens)
    target.cacheReadTokens = numericOrZero(raw.cacheReadTokens)
    target.cacheWriteTokens = numericOrZero(raw.cacheWriteTokens)
    target.cacheInputTokens = numericOrZero(raw.cacheInputTokens)
    target.cacheCalls = countOrZero(raw.cacheCalls)
  }
  readBucket(value.free, ledger.free)
  readBucket(value.paid, ledger.paid)
  for (const raw of value.byModel) {
    if (!isPlainObject(raw)) return null
    if (raw.mode !== 'free' && raw.mode !== 'paid') return null
    if (raw.model !== null && typeof raw.model !== 'string') return null
    ledger.models.push({
      model: raw.model,
      mode: raw.mode,
      calls: countOrZero(raw.calls),
      inputTokens: numericOrZero(raw.inputTokens),
      outputTokens: numericOrZero(raw.outputTokens),
      totalTokens: numericOrZero(raw.totalTokens),
      cacheReadTokens: numericOrZero(raw.cacheReadTokens),
      cacheWriteTokens: numericOrZero(raw.cacheWriteTokens),
      cacheInputTokens: numericOrZero(raw.cacheInputTokens),
      cacheCalls: countOrZero(raw.cacheCalls),
    })
  }
  return ledger
}

function readUsageLedger(filePath) {
  try {
    return normalizeUsageLedger(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch {
    return null
  }
}

function serializeUsageLedger(ledger) {
  return {
    version: LEDGER_VERSION,
    free: cloneUsageBucket(ledger.free),
    paid: cloneUsageBucket(ledger.paid),
    byModel: ledger.models.map(cloneUsageModel).sort(compareUsageModels),
  }
}

/**
 * Create a call log backed by one JSONL file. Records are unbounded by default;
 * optional `maxRecords` / `maxBytes` bounds can still be supplied.
 *
 * @param {{ filePath: string, ledgerFilePath?: string, maxRecords?: number, maxBytes?: number, now?: () => Date }} options
 * @returns {{
 *   record(call: object): object,
 *   list(options?: { mode?: string, status?: string, q?: string, limit?: number, offset?: number }): { calls: object[], total: number },
 *   summary(now?: Date): object,
 *   usageTotals(): { free: object, paid: object, byModel: object[] },
 *   count(): number,
 * }}
 *
 * `record(call)` accepts a full or partial call record, fills a missing `id`
 * (UUID) and `ts` (from `now()`), normalizes/sanitizes it, appends one JSONL
 * line, and returns a clone of the stored record. `list` returns newest-first
 * matching records (empty mode/status means no filter; `status` accepts
 * `success` or `error`; `q` searches requestedModel/actualModel/pathname
 * case-insensitively; `limit` defaults to 50 and is clamped to 1..200).
 *
 * `summary(now)` returns:
 * - `retainedCalls`: number of records currently held (all of them by default).
 * - `last24h`: totals over the same 24 China-time (UTC+8) aligned hourly buckets
 *   as `hourly` (the current hour is partial), so it equals the sum of
 *   `hourly`; calls/successes/errors, `successRate` (`null` for zero calls),
 *   and token/cost sums (missing = 0). Cache fields only count calls whose
 *   upstream response reported cache metadata (`cacheReadTokens` or
 *   `cacheWriteTokens` is a number, including 0): `cacheReadTokens` is the
 *   cached input, `cacheWriteTokens` is input written to cache,
 *   `cacheInputTokens` is the total input (including cache) of those calls,
 *   and `cacheCalls` is their count. `cacheReadTokens / cacheInputTokens` is
 *   the cache hit rate; records without cache metadata are excluded from both
 *   sides so legacy history cannot pull the rate down.
 * - `hourly`: 24 hour buckets aligned to China-time (UTC+8) whole hours, oldest
 *   first, ending with the hour of `now`; each `{ start: ISO, calls,
 *   successes, errors, inputTokens, outputTokens, totalTokens, freeTokens,
 *   paidTokens }`. `start` is the UTC instant of the bucket boundary (UTC+8
 *   whole hours share the same boundaries because the offset is a whole hour).
 *   Token sums follow the same `totalTokens` semantics as the usage ledger;
 *   `freeTokens` covers `mode === 'free'` and `paidTokens` covers
 *   normal/legacy calls.
 * - `daily`: 7 China-time (UTC+8) calendar-day buckets, oldest first, ending
 *   with the China day containing `now`; each `{ date: 'YYYY-MM-DD', calls,
 *   successes, errors }` where `date` is the China calendar date.
 * - `byModel`: top 5 `actualModel` values by calls in the same 24 hourly
 *   buckets as `last24h` (null
 *   models ignored, ties by model name); each with calls/successes/errors,
 *   `successRate`, and token/cost sums.
 * - `recentErrors`: newest 5 failed (`ok !== true`) records, newest first.
 *
 * Records timestamped after `now` are excluded from the time-based aggregates
 * but still retained and eligible for `recentErrors`.
 *
 * `usageTotals()` returns cumulative free/paid buckets and per-model entries
 * with the same fields as the usage ledger: `calls`, `inputTokens`,
 * `outputTokens`, `totalTokens`, `cacheReadTokens`, `cacheWriteTokens`,
 * `cacheInputTokens`, and `cacheCalls`. Ledger files written before cache
 * tracking load with zero cache fields (legacy calls do not enter the cache
 * rate denominator).
 */
export function createCallLog({
  filePath,
  ledgerFilePath = null,
  maxRecords = DEFAULT_MAX_RECORDS,
  maxBytes = DEFAULT_MAX_BYTES,
  now = () => new Date(),
} = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('createCallLog requires a non-empty filePath')
  }
  if (typeof now !== 'function') {
    throw new TypeError('createCallLog requires now to be a function')
  }

  const recordLimit =
    typeof maxRecords === 'number' && Number.isInteger(maxRecords) && maxRecords >= 1
      ? maxRecords
      : DEFAULT_MAX_RECORDS
  const byteLimit =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0
      ? Math.floor(maxBytes)
      : DEFAULT_MAX_BYTES
  const ledgerPath =
    typeof ledgerFilePath === 'string' && ledgerFilePath.trim() !== ''
      ? ledgerFilePath
      : path.join(path.dirname(filePath), DEFAULT_LEDGER_FILE)

  let records = loadRecords(filePath, recordLimit)
  let usageLedger = readUsageLedger(ledgerPath)
  const bootstrapped = usageLedger === null
  if (bootstrapped) {
    usageLedger = createUsageLedger()
    for (const record of records) addRecordToUsageLedger(usageLedger, record)
  }

  function persistUsageLedger() {
    try {
      mkdirSync(path.dirname(ledgerPath), { recursive: true })
      writeFileAtomic(
        ledgerPath,
        `${JSON.stringify(serializeUsageLedger(usageLedger), null, 2)}\n`,
        { mode: CALL_FILE_MODE },
      )
    } catch {
      // Usage totals are diagnostic: keep the in-memory accumulator even if
      // the ledger file cannot be persisted.
    }
  }

  // Upgrade path: when no valid ledger exists yet, seed it from retained call
  // records (and persist so later retention trimming cannot lose historical
  // totals). An empty history does not create files eagerly.
  if (bootstrapped && records.length > 0) persistUsageLedger()

  function persist(record) {
    try {
      mkdirSync(path.dirname(filePath), { recursive: true })
      appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
        encoding: 'utf8',
        mode: CALL_FILE_MODE,
      })
      if (Number.isFinite(byteLimit) && statSync(filePath).size > byteLimit) {
        writeFileAtomic(filePath, serializeRecords(records), { mode: CALL_FILE_MODE })
      }
    } catch {
      // Call history is best-effort: keep the in-memory records even if disk I/O fails,
      // and never let a logging failure surface as a request failure.
    }
  }

  /**
   * Append one call record and return a clone of the stored record.
   * Throws a TypeError for non-object input (programmer misuse).
   */
  function record(call) {
    if (!isPlainObject(call)) {
      throw new TypeError('callLog.record requires a call record object')
    }
    const tsIso = toIsoTimestamp(call.ts) ?? readClock(now).toISOString()
    const stored = buildRecord(call, tsIso)
    records.push(stored)
    if (records.length > recordLimit) {
      records.splice(0, records.length - recordLimit)
    }
    persist(stored)
    addRecordToUsageLedger(usageLedger, stored)
    persistUsageLedger()
    return cloneRecord(stored)
  }

  /**
   * Return `{ calls, total }` where `calls` is the requested newest-first page
   * (clones) and `total` is the number of matching retained records.
   */
  function list(options = {}) {
    const opts = isPlainObject(options) ? options : {}
    const query = typeof opts.q === 'string' ? opts.q.trim().toLowerCase() : ''
    const limit = clampLimit(opts.limit)
    const offset = clampOffset(opts.offset)

    const matched = []
    for (let index = records.length - 1; index >= 0; index--) {
      const item = records[index]
      if (matchesFilters(item, opts.mode, opts.status, query)) matched.push(item)
    }
    const total = matched.length
    const calls = matched.slice(offset, offset + limit).map(cloneRecord)
    return { calls, total }
  }

  function summary(now = new Date()) {
    const reference = coerceDate(now)
    const referenceMs = reference.getTime()
    // China Standard Time (UTC+8) whole hours / calendar days. The offset is a
    // whole hour, so hour boundaries coincide with UTC hour boundaries; day
    // boundaries are China midnight (16:00 UTC the previous day).
    const hourStartMs =
      Math.floor((referenceMs + CHINA_OFFSET_MS) / HOUR_MS) * HOUR_MS - CHINA_OFFSET_MS
    const dayStartMs =
      Math.floor((referenceMs + CHINA_OFFSET_MS) / DAY_MS) * DAY_MS - CHINA_OFFSET_MS
    const hourlyStartMs = hourStartMs - (HOURLY_BUCKETS - 1) * HOUR_MS
    const dailyStartMs = dayStartMs - (DAILY_BUCKETS - 1) * DAY_MS
    const hourlyEndMs = hourlyStartMs + HOURLY_BUCKETS * HOUR_MS

    const hourly = []
    for (let index = 0; index < HOURLY_BUCKETS; index++) {
      hourly.push({
        start: new Date(hourlyStartMs + index * HOUR_MS).toISOString(),
        calls: 0,
        successes: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        freeTokens: 0,
        paidTokens: 0,
      })
    }
    const daily = []
    for (let index = 0; index < DAILY_BUCKETS; index++) {
      daily.push({
        date: new Date(dailyStartMs + index * DAY_MS + CHINA_OFFSET_MS)
          .toISOString()
          .slice(0, 10),
        calls: 0,
        successes: 0,
        errors: 0,
      })
    }

    const last24h = {
      calls: 0,
      successes: 0,
      errors: 0,
      successRate: null,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheInputTokens: 0,
      cacheCalls: 0,
    }
    const modelStats = new Map()
    const recentErrors = []

    for (let index = records.length - 1; index >= 0; index--) {
      const item = records[index]
      const tsMs = Date.parse(item.ts)
      if (!Number.isFinite(tsMs)) continue
      const succeeded = item.ok === true
      const inputTokens = numericOrZero(item.inputTokens)
      const outputTokens = numericOrZero(item.outputTokens)
      const totalTokens = numericOrZero(item.totalTokens)
      const cacheReadTokens = numericOrZero(item.cacheReadTokens)
      const cacheWriteTokens = numericOrZero(item.cacheWriteTokens)
      const hasCacheInfo =
        typeof item.cacheReadTokens === 'number' || typeof item.cacheWriteTokens === 'number'

      if (!succeeded && recentErrors.length < RECENT_ERROR_LIMIT) {
        recentErrors.push(cloneRecord(item))
      }

      // Future-dated records never enter the time-based aggregates.
      if (tsMs > referenceMs) continue

      if (tsMs >= hourlyStartMs && tsMs < hourlyEndMs) {
        const bucket = hourly[Math.floor((tsMs - hourlyStartMs) / HOUR_MS)]
        bucket.calls += 1
        if (succeeded) bucket.successes += 1
        else bucket.errors += 1
        bucket.inputTokens += inputTokens
        bucket.outputTokens += outputTokens
        bucket.totalTokens += totalTokens
        if (usageCategory(item.mode) === 'free') bucket.freeTokens += totalTokens
        else bucket.paidTokens += totalTokens

        const costUsd = numericOrZero(item.costUsd)
        const durationMs = numericOrZero(item.durationMs)

        last24h.calls += 1
        if (succeeded) last24h.successes += 1
        else last24h.errors += 1
        last24h.inputTokens += inputTokens
        last24h.outputTokens += outputTokens
        last24h.totalTokens += totalTokens
        last24h.costUsd += costUsd
        last24h.cacheReadTokens += cacheReadTokens
        last24h.cacheWriteTokens += cacheWriteTokens
        if (hasCacheInfo) {
          last24h.cacheCalls += 1
          last24h.cacheInputTokens += inputTokens
        }

        if (typeof item.actualModel === 'string' && item.actualModel !== '') {
          let entry = modelStats.get(item.actualModel)
          if (entry === undefined) {
            entry = {
              model: item.actualModel,
              calls: 0,
              successes: 0,
              errors: 0,
              inputTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              costUsd: 0,
              durationMs: 0,
            }
            modelStats.set(item.actualModel, entry)
          }
          entry.calls += 1
          if (succeeded) entry.successes += 1
          else entry.errors += 1
          entry.inputTokens += inputTokens
          entry.outputTokens += outputTokens
          entry.totalTokens += totalTokens
          entry.costUsd += costUsd
          entry.durationMs += durationMs
        }
      }

      if (tsMs >= dailyStartMs && tsMs < dailyStartMs + DAILY_BUCKETS * DAY_MS) {
        const bucket = daily[Math.floor((tsMs - dailyStartMs) / DAY_MS)]
        bucket.calls += 1
        if (succeeded) bucket.successes += 1
        else bucket.errors += 1
      }
    }

    last24h.successRate = last24h.calls === 0 ? null : last24h.successes / last24h.calls

    const byModel = [...modelStats.values()]
      .sort(
        (left, right) =>
          right.calls - left.calls ||
          (left.model < right.model ? -1 : left.model > right.model ? 1 : 0),
      )
      .slice(0, TOP_MODEL_LIMIT)
      .map((entry) => ({
        model: entry.model,
        calls: entry.calls,
        successes: entry.successes,
        errors: entry.errors,
        successRate: entry.successes / entry.calls,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        totalTokens: entry.totalTokens,
        costUsd: entry.costUsd,
        durationMs: entry.durationMs,
      }))

    return {
      retainedCalls: records.length,
      last24h,
      hourly,
      daily,
      byModel,
      recentErrors,
    }
  }

  function count() {
    return records.length
  }

  function usageTotals() {
    return {
      free: cloneUsageBucket(usageLedger.free),
      paid: cloneUsageBucket(usageLedger.paid),
      byModel: usageLedger.models.map(cloneUsageModel).sort(compareUsageModels),
    }
  }

  return { record, list, summary, usageTotals, count }
}
