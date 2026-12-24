import { readFileSync } from 'node:fs'

import { writeFileAtomic } from './atomic-file.mjs'

/**
 * Monthly Go quota forecast helpers and the small sampling store behind the
 * dashboard forecast chart.
 *
 * Upstream `/v1/usage` only exposes the current percentages and reset
 * timestamps, not a usage history. The store keeps sparse monthly samples for
 * the current billing cycle in `<dataDir>/go-usage-history.json` (the file
 * contains only timestamps and percentages — no keys or request content), and
 * the forecast extrapolates the elapsed-period average rate to the reset time.
 */

export const GO_USAGE_HISTORY_VERSION = 1
export const GO_USAGE_HISTORY_FILE = 'go-usage-history.json'
export const GO_USAGE_POLL_INTERVAL_MS = 60 * 60 * 1000
export const GO_USAGE_SAMPLE_INTERVAL_MS = GO_USAGE_POLL_INTERVAL_MS
export const GO_USAGE_MAX_SAMPLES = 3200

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_RETURNED_HISTORY = 240

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function timeMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function percentValue(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function roundTo(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * Same UTC day-of-month/time one month before the reset instant. Clamps to the
 * last valid day when the previous month is shorter (e.g. Mar 31 -> Feb 28).
 */
function previousMonthSameTimeUtc(ms) {
  const end = new Date(ms)
  const year = end.getUTCFullYear()
  const month = end.getUTCMonth() - 1
  const target = new Date(Date.UTC(
    year,
    month,
    Math.min(
      end.getUTCDate(),
      new Date(Date.UTC(year, month + 1, 0)).getUTCDate(),
    ),
    end.getUTCHours(),
    end.getUTCMinutes(),
    end.getUTCSeconds(),
    end.getUTCMilliseconds(),
  ))
  return target.getTime()
}

/**
 * Resolve the current monthly billing cycle from the next reset timestamp.
 * Returns null for an invalid reset timestamp.
 */
export function monthlyQuotaWindow(resetsAt) {
  const endMs = timeMs(resetsAt)
  if (endMs === null) return null
  const startMs = previousMonthSameTimeUtc(endMs)
  if (!Number.isFinite(startMs) || startMs >= endMs) return null
  return { startMs, endMs }
}

function normalizeSamples(samples, startMs, endMs) {
  const cleaned = []
  if (Array.isArray(samples)) {
    for (const raw of samples) {
      if (!isPlainObject(raw)) continue
      const ms = timeMs(raw.at)
      const percent = percentValue(raw.percent)
      if (ms === null || percent === null) continue
      if (ms < startMs || ms > endMs) continue
      cleaned.push({ ms, percent })
    }
  }
  cleaned.sort((left, right) => left.ms - right.ms)
  const deduped = []
  for (const item of cleaned) {
    if (deduped.length > 0 && deduped[deduped.length - 1].ms === item.ms) {
      deduped[deduped.length - 1] = item
    } else {
      deduped.push(item)
    }
  }
  return deduped
}

function downsampleHistory(history, limit = MAX_RETURNED_HISTORY) {
  if (history.length <= limit) return history
  const lastIndex = history.length - 1
  const result = []
  for (let index = 0; index < limit; index += 1) {
    const pick = Math.round((index * lastIndex) / (limit - 1))
    const item = history[pick]
    if (result.length === 0 || result[result.length - 1].ms !== item.ms) result.push(item)
  }
  if (result[result.length - 1].ms !== history[lastIndex].ms) result.push(history[lastIndex])
  return result
}

/**
 * Build the dashboard monthly forecast from the current usage and optional
 * sampled history. Extrapolation uses the average rate since the cycle start:
 * `used * (totalMs / elapsedMs)`. Returns null outside the billing cycle or
 * when the inputs are invalid.
 */
export function buildMonthlyForecast({
  nowMs,
  usedPercent,
  resetsAt,
  samples = [],
} = {}) {
  const now = timeMs(nowMs)
  const used = percentValue(usedPercent)
  const window = monthlyQuotaWindow(resetsAt)
  if (now === null || used === null || window === null) return null
  if (now <= window.startMs || now >= window.endMs) return null

  const elapsedMs = now - window.startMs
  const totalMs = window.endMs - window.startMs
  const dailyAverage = used / (elapsedMs / DAY_MS)
  const projected = used * (totalMs / elapsedMs)
  const projectedRounded = roundTo(projected, 1)

  const normalized = normalizeSamples(samples, window.startMs, now)
  if (normalized.length > 0 && normalized[normalized.length - 1].ms === now) {
    normalized[normalized.length - 1] = { ms: now, percent: used }
  } else {
    normalized.push({ ms: now, percent: used })
  }
  const history = downsampleHistory(normalized)

  return {
    window: 'monthly',
    asOf: new Date(now).toISOString(),
    periodStart: new Date(window.startMs).toISOString(),
    resetsAt: new Date(window.endMs).toISOString(),
    usedPercent: roundTo(used, 2),
    projectedPercent: projectedRounded,
    dailyAveragePercent: roundTo(dailyAverage, 1),
    willExceed: projectedRounded >= 100,
    history: history.map((item) => ({
      at: new Date(item.ms).toISOString(),
      percent: roundTo(item.percent, 2),
    })),
  }
}

function serializeSamples(samples) {
  return samples.map((item) => ({
    at: new Date(item.ms).toISOString(),
    percent: roundTo(item.percent, 2),
  }))
}

function readHistoryFile(filePath, window) {
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return { samples: [], writable: true }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { samples: [], writable: true }
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.samples)) {
    return { samples: [], writable: true }
  }
  const storedEndMs = timeMs(parsed.resetsAt)
  if (storedEndMs === null || storedEndMs !== window.endMs) {
    return { samples: [], writable: true }
  }
  const samples = normalizeSamples(parsed.samples, window.startMs, window.endMs)
  return { samples, writable: false }
}

/**
 * Record a sparse monthly usage sample for the current cycle. Samples are
 * throttled to one per `minIntervalMs` (default: hourly, matching the
 * upstream poll interval); malformed files and write failures never throw
 * (the caller still receives the in-memory samples).
 *
 * @returns {{ at: string, percent: number }[]} current-cycle samples
 */
export function recordMonthlyUsageSample(filePath, {
  atMs,
  percent,
  resetsAt,
  minIntervalMs = GO_USAGE_SAMPLE_INTERVAL_MS,
  maxSamples = GO_USAGE_MAX_SAMPLES,
} = {}) {
  const window = monthlyQuotaWindow(resetsAt)
  const sampleMs = timeMs(atMs)
  const samplePercent = percentValue(percent)
  if (
    typeof filePath !== 'string'
    || filePath.trim() === ''
    || window === null
    || sampleMs === null
    || samplePercent === null
    || sampleMs < window.startMs
    || sampleMs > window.endMs
  ) {
    return []
  }

  const interval = typeof minIntervalMs === 'number' && Number.isFinite(minIntervalMs) && minIntervalMs >= 0
    ? minIntervalMs
    : GO_USAGE_SAMPLE_INTERVAL_MS
  const max = Number.isInteger(maxSamples) && maxSamples > 0 ? maxSamples : GO_USAGE_MAX_SAMPLES

  const loaded = readHistoryFile(filePath, window)
  let samples = loaded.samples
  let needsWrite = loaded.writable

  const last = samples.length > 0 ? samples[samples.length - 1] : null
  if (last === null || sampleMs - last.ms >= interval) {
    samples = [...samples, { ms: sampleMs, percent: samplePercent }]
    needsWrite = true
  } else if (last.ms === sampleMs && last.percent !== samplePercent) {
    samples = [...samples.slice(0, -1), { ms: sampleMs, percent: samplePercent }]
    needsWrite = true
  }
  if (samples.length > max) samples = samples.slice(-max)

  if (needsWrite) {
    try {
      writeFileAtomic(
        filePath,
        `${JSON.stringify({
          version: GO_USAGE_HISTORY_VERSION,
          resetsAt: new Date(window.endMs).toISOString(),
          samples: serializeSamples(samples),
        }, null, 2)}\n`,
      )
    } catch {
      // History is best-effort; keep serving the current forecast.
    }
  }

  return serializeSamples(samples)
}
