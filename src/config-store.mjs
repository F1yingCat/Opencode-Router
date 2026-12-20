import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { writeFileAtomic } from './atomic-file.mjs'

const CONFIG_VERSION = 1
const DEFAULT_NORMAL_MODEL = 'deepseek-v4.1-flash'
const DEFAULT_COOLDOWN_SECONDS = 600
const CONFIG_FILE_MODE = 0o600
const KEY_MODES = new Set(['normal', 'free'])

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/**
 * Generate a virtual access key. The prefix encodes the mode so users and
 * logs can tell the two keys apart without revealing the secret.
 */
export function generateVirtualKey(mode) {
  if (!KEY_MODES.has(mode)) {
    throw new Error(`Invalid virtual key mode: ${JSON.stringify(mode)}`)
  }
  return `opg_${mode}_${randomBytes(16).toString('hex')}`
}

/**
 * Build a fresh default configuration. Every call generates new keys and new
 * nested objects, so callers can safely mutate the result.
 */
export function createDefaultConfig() {
  return {
    version: CONFIG_VERSION,
    upstream: { baseUrl: '', apiKey: '' },
    keys: { normal: generateVirtualKey('normal'), free: generateVirtualKey('free') },
    models: {
      normalDefault: DEFAULT_NORMAL_MODEL,
      normalEnabled: [DEFAULT_NORMAL_MODEL],
      freeModels: [],
    },
    freePolicy: { cooldownSeconds: DEFAULT_COOLDOWN_SECONDS },
  }
}

function stringField(source, key, fallback) {
  if (hasOwn(source, key) && typeof source[key] === 'string') return source[key]
  return fallback
}

function keyField(rawKeys, mode, fallbackKey) {
  const value = rawKeys[mode]
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return fallbackKey
}

function normalDefaultField(rawModels, fallback) {
  if (!hasOwn(rawModels, 'normalDefault')) return fallback
  const value = rawModels.normalDefault
  if (value === null) return null
  if (typeof value === 'string') return value.trim() === '' ? null : value
  return fallback
}

function normalEnabledField(rawModels, fallback) {
  if (!Array.isArray(rawModels.normalEnabled)) return [...fallback]
  return rawModels.normalEnabled.filter((id) => typeof id === 'string' && id !== '')
}

function freeModelsField(rawModels, fallback) {
  if (!Array.isArray(rawModels.freeModels)) {
    return fallback.map((entry) => ({ id: entry.id, enabled: entry.enabled }))
  }
  const entries = []
  for (const entry of rawModels.freeModels) {
    if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id === '') continue
    entries.push({
      id: entry.id,
      enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
    })
  }
  return entries
}

function cooldownField(rawPolicy, fallback) {
  const value = rawPolicy.cooldownSeconds
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return fallback
}

/**
 * Merge a parsed config with defaults/fallbacks, producing exactly the spec
 * shape. Missing or wrong-typed fields come from `fallback`; explicit empty
 * values (for example `normalDefault: null`, `normalEnabled: []`) are kept.
 */
function normalizeConfig(raw, fallback) {
  const rawUpstream = isPlainObject(raw.upstream) ? raw.upstream : {}
  const rawKeys = isPlainObject(raw.keys) ? raw.keys : {}
  const rawModels = isPlainObject(raw.models) ? raw.models : {}
  const rawPolicy = isPlainObject(raw.freePolicy) ? raw.freePolicy : {}

  return {
    version:
      typeof raw.version === 'number' && Number.isFinite(raw.version)
        ? raw.version
        : fallback.version,
    upstream: {
      baseUrl: stringField(rawUpstream, 'baseUrl', fallback.upstream.baseUrl),
      apiKey: stringField(rawUpstream, 'apiKey', fallback.upstream.apiKey),
    },
    keys: {
      normal: keyField(rawKeys, 'normal', fallback.keys.normal),
      free: keyField(rawKeys, 'free', fallback.keys.free),
    },
    models: {
      normalDefault: normalDefaultField(rawModels, fallback.models.normalDefault),
      normalEnabled: normalEnabledField(rawModels, fallback.models.normalEnabled),
      freeModels: freeModelsField(rawModels, fallback.models.freeModels),
    },
    freePolicy: {
      cooldownSeconds: cooldownField(rawPolicy, fallback.freePolicy.cooldownSeconds),
    },
  }
}

function formatConfig(config) {
  return `${JSON.stringify(config, null, 2)}\n`
}

/**
 * Persistent config store backed by one JSON file. Reads and writes are
 * synchronous and atomic; callers always receive deep clones so mutating a
 * snapshot cannot corrupt in-memory or on-disk state.
 *
 * `now` is accepted for interface stability with injected-clock callers; the
 * persisted config shape has no timestamp field.
 */
export function createConfigStore({ filePath, now = () => new Date() } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('createConfigStore requires a non-empty filePath')
  }
  void now

  let current = null

  function persist(config) {
    writeFileAtomic(filePath, formatConfig(config), { mode: CONFIG_FILE_MODE })
  }

  function load() {
    let text
    try {
      text = readFileSync(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const config = createDefaultConfig()
        persist(config)
        current = config
        return current
      }
      const reason = error?.code ?? error?.message ?? 'unknown error'
      throw new Error(`Unable to read config file ${filePath}: ${reason}`)
    }

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(`Invalid config file ${filePath}: expected valid JSON`)
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid config file ${filePath}: expected a JSON object`)
    }

    // Merge missing fields from defaults, then persist only if something was
    // filled in or repaired so keys generated now stay stable on reload.
    const defaults = createDefaultConfig()
    const normalized = normalizeConfig(parsed, defaults)
    if (JSON.stringify(parsed) !== JSON.stringify(normalized)) {
      persist(normalized)
    }
    current = normalized
    return current
  }

  function snapshot() {
    if (current === null) load()
    return structuredClone(current)
  }

  function get() {
    return snapshot()
  }

  /**
   * Apply `mutator(draft)` to a deep clone of the current config, persist the
   * result atomically, then return a clone of the saved config. The mutator
   * may either mutate the draft in place or return a replacement object; a
   * thrown mutator or failed write leaves the store unchanged.
   */
  function update(mutator) {
    if (typeof mutator !== 'function') {
      throw new TypeError('configStore.update requires a mutator function')
    }
    if (current === null) load()

    const draft = structuredClone(current)
    const returned = mutator(draft)
    const candidateRaw = isPlainObject(returned) ? returned : draft
    const candidate = normalizeConfig(candidateRaw, current)

    persist(candidate)
    current = candidate
    return structuredClone(current)
  }

  /**
   * Replace one virtual key, leaving the other key and all other settings
   * untouched. Returns a clone of the updated config.
   */
  function regenerateKey(mode) {
    if (!KEY_MODES.has(mode)) {
      throw new Error(`Invalid virtual key mode: ${JSON.stringify(mode)}`)
    }
    return update((draft) => {
      let next = generateVirtualKey(mode)
      while (next === draft.keys[mode]) next = generateVirtualKey(mode)
      draft.keys[mode] = next
    })
  }

  return { get, update, regenerateKey, filePath }
}
