import { readFileSync } from 'node:fs'

import { writeFileAtomic } from './atomic-file.mjs'

/**
 * Persistent store for free models that upstream rejected for a region or
 * training-consent reason. Only the model id, a coarse reason, the HTTP status
 * and a detection timestamp are stored; upstream error bodies are never
 * persisted.
 *
 * Missing files load as empty. Unreadable or corrupt files also load as empty
 * instead of failing startup, and the next write replaces the bad file. Write
 * failures are best-effort: the in-memory state stays authoritative for the
 * running process.
 */

const STORE_VERSION = 1
const ALLOWED_REASONS = new Set(['region', 'training'])
const DETECTED_STATUS = 403
const MAX_ID_LENGTH = 256
const MAX_TIMESTAMP_LENGTH = 64

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function normalizedId(value) {
  if (typeof value !== 'string') return null
  const id = value.trim()
  if (id === '' || id.length > MAX_ID_LENGTH) return null
  return id
}

function normalizedTimestamp(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || text.length > MAX_TIMESTAMP_LENGTH) return null
  return text
}

function normalizeEntry(raw) {
  if (!isPlainObject(raw)) return null
  if (!ALLOWED_REASONS.has(raw.reason)) return null
  const detectedAt = normalizedTimestamp(raw.detectedAt)
  if (detectedAt === null) return null
  return {
    reason: raw.reason,
    status: DETECTED_STATUS,
    detectedAt,
  }
}

/**
 * @param {{ filePath: string, now?: () => Date | number }} options
 * @returns {{
 *   get(id: string): { reason: 'region' | 'training', status: 403, detectedAt: string } | null,
 *   markUnavailable(id: string, options: { reason: 'region' | 'training' }): object | null,
 *   clear(id: string): void,
 *   clearAll(): void,
 *   snapshot(): { version: number, unavailable: Record<string, object> },
 * }}
 */
export function createAvailabilityStore({ filePath, now = () => new Date() } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('createAvailabilityStore requires a non-empty filePath')
  }
  if (typeof now !== 'function') {
    throw new TypeError('createAvailabilityStore requires now to be a function')
  }

  const entries = new Map()

  function clockIso() {
    let value
    try {
      value = now()
    } catch {
      value = new Date()
    }
    let ms = NaN
    if (typeof value === 'number' && Number.isFinite(value)) ms = value
    else if (value instanceof Date) ms = value.getTime()
    if (!Number.isFinite(ms)) ms = Date.now()
    return new Date(ms).toISOString()
  }

  function sortedEntries() {
    return [...entries.entries()].sort(([left], [right]) => left.localeCompare(right))
  }

  function snapshotObject() {
    const result = {}
    for (const [id, entry] of sortedEntries()) {
      result[id] = { reason: entry.reason, status: entry.status, detectedAt: entry.detectedAt }
    }
    return result
  }

  function persist() {
    try {
      const text = `${JSON.stringify({ version: STORE_VERSION, unavailable: snapshotObject() }, null, 2)}\n`
      writeFileAtomic(filePath, text)
      return true
    } catch {
      return false
    }
  }

  function load() {
    let text
    try {
      text = readFileSync(filePath, 'utf8')
    } catch {
      return
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.unavailable)) return
    for (const [rawId, rawEntry] of Object.entries(parsed.unavailable)) {
      const id = normalizedId(rawId)
      if (id === null || entries.has(id)) continue
      const entry = normalizeEntry(rawEntry)
      if (entry !== null) entries.set(id, entry)
    }
  }

  load()

  function get(id) {
    const key = normalizedId(id)
    if (key === null) return null
    const entry = entries.get(key)
    return entry === undefined ? null : { ...entry }
  }

  function markUnavailable(id, options = {}) {
    const key = normalizedId(id)
    const reason = isPlainObject(options) ? options.reason : null
    if (key === null || !ALLOWED_REASONS.has(reason)) return null
    const entry = { reason, status: DETECTED_STATUS, detectedAt: clockIso() }
    entries.set(key, entry)
    persist()
    return { ...entry }
  }

  function clear(id) {
    const key = normalizedId(id)
    if (key === null || !entries.has(key)) return
    entries.delete(key)
    persist()
  }

  function clearAll() {
    entries.clear()
    persist()
  }

  function snapshot() {
    return { version: STORE_VERSION, unavailable: snapshotObject() }
  }

  return { get, markUnavailable, clear, clearAll, snapshot }
}
