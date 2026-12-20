import path from 'node:path'

import { createSessionStore, resolveSessionId, SESSION_HEADER } from './session.mjs'

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 8787
export const DEFAULT_UPSTREAM_BASE_URL = 'https://opencode.ai/inference/go/'
export const MAX_BODY_BYTES = 64 * 1024 * 1024
export const CATALOG_REFRESH_MS = 5 * 60 * 1000

const UPSTREAM_INVALID_REASON = 'must be an absolute http(s) URL'
const API_KEY_INVALID_REASON = 'must contain visible ASCII characters only'
const UPSTREAM_INVALID_MESSAGE = `Invalid upstream base URL: ${UPSTREAM_INVALID_REASON}`
const API_KEY_INVALID_MESSAGE = `Invalid upstream API key: ${API_KEY_INVALID_REASON}`
const VISIBLE_ASCII = /^[\x21-\x7E]+$/

function parsePort(rawValue) {
  const text = String(rawValue).trim()
  const port = Number(text)
  if (!/^\d+$/.test(text) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid OPENCODE_PROXY_PORT: ${JSON.stringify(rawValue)}`)
  }
  return port
}

/**
 * Validate an upstream base URL and ensure it ends with a single trailing
 * slash so relative `v1/models` style joins resolve under the base path.
 */
export function normalizeUpstreamBaseUrl(raw) {
  if (typeof raw !== 'string') throw new Error(UPSTREAM_INVALID_MESSAGE)
  const text = raw.trim()
  if (text === '') throw new Error(UPSTREAM_INVALID_MESSAGE)

  let url
  try {
    url = new URL(text)
  } catch {
    throw new Error(UPSTREAM_INVALID_MESSAGE)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(UPSTREAM_INVALID_MESSAGE)
  }
  // Credentials are rejected because Node's `fetch` refuses URLs that include
  // them (breaking catalog refresh and connection probes), and a query string
  // or fragment would either leak or be dropped silently by path joins. Only a
  // bare http(s) base URL is accepted; the raw value is never echoed.
  if (url.username !== '' || url.password !== '' || text.includes('?') || text.includes('#')) {
    throw new Error(UPSTREAM_INVALID_MESSAGE)
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

/**
 * Normalize a configured upstream API key. Blank values mean "no key".
 * Only visible ASCII is accepted because the key is sent in an HTTP header.
 */
export function validateApiKey(raw) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') throw new Error(API_KEY_INVALID_MESSAGE)
  const text = raw.trim()
  if (text === '') return null
  if (!VISIBLE_ASCII.test(text)) throw new Error(API_KEY_INVALID_MESSAGE)
  return text
}

function parseUpstreamEnv(rawValue) {
  try {
    return normalizeUpstreamBaseUrl(rawValue)
  } catch {
    throw new Error(`Invalid OPENCODE_UPSTREAM: ${UPSTREAM_INVALID_REASON}`)
  }
}

function parseApiKeyEnv(rawValue) {
  try {
    return validateApiKey(rawValue)
  } catch {
    throw new Error(`Invalid OPENCODE_API_KEY: ${API_KEY_INVALID_REASON}`)
  }
}

function resolveRuntimeSession(env, sessionFile) {
  const configuredSession = resolveSessionId(
    { [SESSION_HEADER]: env.OPENCODE_SESSION_ID },
    null,
  )
  return configuredSession ?? createSessionStore({ filePath: sessionFile }).load()
}

/**
 * Load environment/runtime settings for the gateway. Environment values keep
 * their existing env-only behavior; upstream overrides stay `null` when unset so
 * the config store can supply saved values.
 */
export function loadRuntimeConfig(env = {}, { baseDir } = {}) {
  const vars = env ?? {}
  if (typeof baseDir !== 'string' || baseDir.trim() === '') {
    throw new TypeError('loadRuntimeConfig requires a baseDir')
  }

  const host = vars.OPENCODE_PROXY_HOST?.trim() || DEFAULT_HOST
  const port = parsePort(vars.OPENCODE_PROXY_PORT ?? DEFAULT_PORT)
  const adminAllowLan = ['1', 'true', 'yes', 'on'].includes(
    String(vars.OPENCODE_ADMIN_ALLOW_LAN ?? '').trim().toLowerCase(),
  )

  const configuredDataDir = vars.OPENCODE_DATA_DIR?.trim()
  const dataDir = configuredDataDir
    ? path.resolve(baseDir, configuredDataDir)
    : path.join(baseDir, 'data')

  const configuredSessionFile = vars.OPENCODE_SESSION_FILE?.trim()
  const sessionFile = configuredSessionFile
    ? path.resolve(baseDir, configuredSessionFile)
    : path.join(dataDir, 'session-id')

  const rawUpstream = vars.OPENCODE_UPSTREAM?.trim()
  const upstreamOverride = rawUpstream ? parseUpstreamEnv(rawUpstream) : null
  const apiKeyOverride = parseApiKeyEnv(vars.OPENCODE_API_KEY)
  const sessionId = resolveRuntimeSession(vars, sessionFile)

  return {
    host,
    port,
    adminAllowLan,
    dataDir,
    sessionId,
    sessionFile,
    upstreamOverride,
    apiKeyOverride,
    maxBodyBytes: MAX_BODY_BYTES,
    catalogRefreshMs: CATALOG_REFRESH_MS,
  }
}

/**
 * Resolve the effective upstream endpoint and key: environment override >
 * saved config > default (or none). Saved values that fail validation are
 * ignored so a hand-edited config cannot crash every request.
 */
export function resolveUpstreamSettings(runtime = {}, config = {}) {
  const runtimeSettings = runtime ?? {}
  const saved =
    config?.upstream !== null
    && typeof config?.upstream === 'object'
    && !Array.isArray(config.upstream)
      ? config.upstream
      : {}

  const envBaseUrl =
    runtimeSettings.upstreamOverride === undefined || runtimeSettings.upstreamOverride === null
      ? null
      : normalizeUpstreamBaseUrl(runtimeSettings.upstreamOverride)

  let baseUrl
  let baseUrlSource
  if (envBaseUrl !== null) {
    baseUrl = envBaseUrl
    baseUrlSource = 'env'
  } else {
    let savedBaseUrl = null
    try {
      savedBaseUrl =
        typeof saved.baseUrl === 'string' ? normalizeUpstreamBaseUrl(saved.baseUrl) : null
    } catch {
      savedBaseUrl = null
    }
    if (savedBaseUrl !== null) {
      baseUrl = savedBaseUrl
      baseUrlSource = 'config'
    } else {
      baseUrl = DEFAULT_UPSTREAM_BASE_URL
      baseUrlSource = 'default'
    }
  }

  const envApiKey =
    runtimeSettings.apiKeyOverride === undefined || runtimeSettings.apiKeyOverride === null
      ? null
      : validateApiKey(runtimeSettings.apiKeyOverride)

  let apiKey = null
  let apiKeySource = 'none'
  if (envApiKey !== null) {
    apiKey = envApiKey
    apiKeySource = 'env'
  } else {
    let savedApiKey = null
    try {
      savedApiKey = validateApiKey(saved.apiKey)
    } catch {
      savedApiKey = null
    }
    if (savedApiKey !== null) {
      apiKey = savedApiKey
      apiKeySource = 'config'
    }
  }

  return { baseUrl, baseUrlSource, apiKey, apiKeySource }
}

/**
 * Mask a secret for display. Short values reveal nothing; longer values show
 * only a small fixed prefix and suffix so the full value is never recoverable.
 */
export function maskSecret(value) {
  if (value === undefined || value === null) return ''
  const text = String(value)
  if (text === '') return ''
  if (text.length <= 6) return '••••••'
  if (text.length < 12) return `${text.slice(0, 2)}…${text.slice(-2)}`
  return `${text.slice(0, 3)}…${text.slice(-4)}`
}
