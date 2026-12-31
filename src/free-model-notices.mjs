import { readFileSync } from 'node:fs'

import { writeFileAtomic } from './atomic-file.mjs'

/**
 * Persistent discovery state for free chat models.
 *
 * `seen` is the ever-seen baseline: the first successful catalog refresh with
 * a store seeds it silently, and models remain in it even after they are
 * removed or disabled so they are not announced again if they return.
 * `pending` holds newly discovered ids until the admin page acknowledges them;
 * the state API exposes it and a refresh stores it even while the console is
 * closed. Nothing outside the model ids is persisted, and failures are
 * best-effort so a notice-store problem never fails a catalog refresh.
 */

const STORE_VERSION = 1
const MAX_ID_LENGTH = 256

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function normalizeIds(value) {
  const ids = []
  const seen = new Set()
  for (const raw of Array.isArray(value) ? value : []) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (id === '' || id.length > MAX_ID_LENGTH || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * @param {{ filePath: string }} options
 * @returns {{
 *   observe(freeIds: string[]): { baseline: boolean, freshIds: string[], pendingIds: string[], seenIds: string[] },
 *   acknowledge(): { cleared: boolean, pendingIds: string[] },
 *   snapshot(): { initialized: boolean, seen: string[], pending: string[] },
 * }}
 */
export function createFreeModelNoticeStore({ filePath } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('createFreeModelNoticeStore requires a non-empty filePath')
  }

  let initialized = false
  let seen = []
  let pending = []

  function persist() {
    try {
      const text = `${JSON.stringify({ version: STORE_VERSION, initialized, seen, pending })}\n`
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
    if (!isPlainObject(parsed) || !Array.isArray(parsed.seen)) return
    initialized = true
    seen = normalizeIds(parsed.seen)
    pending = normalizeIds(parsed.pending)
  }

  function snapshot() {
    return {
      initialized,
      seen: [...seen],
      pending: [...pending],
    }
  }

  /**
   * Record one successful catalog result. The first call only seeds the
   * baseline; later calls append never-before-seen free ids to `pending` in
   * catalog order while preserving the existing pending order. Pending ids
   * that are no longer free are dropped. Returns copies for tests/callers.
   */
  function observe(freeIds) {
    const free = normalizeIds(freeIds)
    const freeSet = new Set(free)
    if (!initialized) {
      initialized = true
      seen = free
      pending = []
      persist()
      return { baseline: true, freshIds: [], pendingIds: [], seenIds: [...seen] }
    }

    const known = new Set(seen)
    const freshIds = free.filter((id) => !known.has(id))
    const pendingSet = new Set(pending.filter((id) => freeSet.has(id)))
    for (const id of freshIds) pendingSet.add(id)
    const orderedPending = []
    for (const id of [...pending, ...freshIds]) {
      if (!pendingSet.has(id)) continue
      pendingSet.delete(id)
      orderedPending.push(id)
    }

    for (const id of free) {
      if (known.has(id)) continue
      known.add(id)
      seen.push(id)
    }
    const pendingChanged =
      orderedPending.length !== pending.length
      || orderedPending.some((id, index) => id !== pending[index])
    pending = orderedPending
    if (freshIds.length > 0 || pendingChanged) persist()

    return {
      baseline: false,
      freshIds: [...freshIds],
      pendingIds: [...pending],
      seenIds: [...seen],
    }
  }

  function acknowledge() {
    if (pending.length === 0) {
      return { cleared: false, pendingIds: [] }
    }
    pending = []
    persist()
    return { cleared: true, pendingIds: [] }
  }

  load()
  return { observe, acknowledge, snapshot }
}
