import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

/**
 * Authentication, credential stripping, and admin request guards.
 *
 * Client credentials may arrive in any of four carriers. We accept only
 * visible ASCII values, compare keys through SHA-256 digests with
 * `crypto.timingSafeEqual`, and remove every client credential carrier before
 * forwarding so virtual keys never reach the upstream service.
 */

export const ADMIN_CSRF_HEADER = 'x-requested-with'
export const ADMIN_CSRF_VALUE = 'opencode-go-proxy'
export const ADMIN_JSON_MEDIA_TYPE = 'application/json'

const CREDENTIAL_HEADER_NAMES = new Set(['authorization', 'x-api-key', 'x-goog-api-key'])
const VISIBLE_ASCII = /^[\x21-\x7E]+$/
const BEARER_SCHEME = /^bearer[ \t]+(.*)$/i
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])
const DEFAULT_HTTP_PORT = 80

// Admin guard failures. `checkAdminAccess` returns 403 `admin_forbidden` for
// both a non-loopback remote address and a missing/non-loopback Host.
// `checkAdminMutation` checks the CSRF header first (403
// `admin_csrf_required`), then the JSON content type (415
// `admin_json_required`), then the optional Origin against Host (403
// `admin_origin_mismatch`).

function findHeader(headers, name) {
  if (headers === null || typeof headers !== 'object') return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === name) return value
  }
  return undefined
}

function firstHeaderValue(value) {
  return Array.isArray(value) ? value[0] : value
}

function getHeaderString(headers, name) {
  return firstHeaderValue(findHeader(headers, name))
}

function normalizeCredential(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text === '' || !VISIBLE_ASCII.test(text)) return null
  return text
}

function parseBearerValue(raw) {
  if (typeof raw !== 'string') return null
  const match = BEARER_SCHEME.exec(raw.trim())
  if (match === null) return null
  return normalizeCredential(match[1])
}

function toSearchParams(searchParams) {
  if (searchParams instanceof URLSearchParams) return searchParams
  if (typeof searchParams === 'string') {
    const text = searchParams.startsWith('?') ? searchParams.slice(1) : searchParams
    return new URLSearchParams(text)
  }
  if (
    searchParams !== null
    && typeof searchParams === 'object'
    && typeof searchParams.get === 'function'
  ) {
    return searchParams
  }
  return new URLSearchParams()
}

/**
 * Extract the client credential from the first usable carrier in precedence
 * order: `Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, `?key=`.
 * Malformed or blank carriers fall through to the next one. Header names are
 * compared case-insensitively; array values use their first entry.
 *
 * `searchParams` may be a `URLSearchParams` (preferred), a raw query string,
 * or null/undefined.
 */
export function extractClientCredential(headers, searchParams) {
  const bearer = parseBearerValue(getHeaderString(headers, 'authorization'))
  if (bearer !== null) return { value: bearer, source: 'authorization' }

  for (const name of ['x-api-key', 'x-goog-api-key']) {
    const value = normalizeCredential(getHeaderString(headers, name))
    if (value !== null) return { value, source: name }
  }

  const queryValue = normalizeCredential(toSearchParams(searchParams).get('key') ?? null)
  if (queryValue !== null) return { value: queryValue, source: 'query' }

  return { value: null, source: null }
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest()
}

function digestMatches(valueDigest, candidate) {
  if (typeof candidate !== 'string') return false
  const expected = candidate.trim()
  if (expected === '') return false
  return timingSafeEqual(valueDigest, sha256(expected))
}

/**
 * Match a client credential against the two virtual keys and the effective
 * upstream key. All comparisons run over SHA-256 digests with
 * `crypto.timingSafeEqual`; blank or missing configured keys never match.
 */
export function matchClientKey(value, keyConfig = {}) {
  if (typeof value !== 'string') return null
  const candidate = value.trim()
  if (candidate === '') return null

  const { normal, free, legacyUpstream } = keyConfig ?? {}
  const valueDigest = sha256(candidate)
  const normalMatches = digestMatches(valueDigest, normal)
  const freeMatches = digestMatches(valueDigest, free)
  const legacyMatches = digestMatches(valueDigest, legacyUpstream)

  if (normalMatches) return { mode: 'normal', keySource: 'virtual-normal' }
  if (freeMatches) return { mode: 'free', keySource: 'virtual-free' }
  if (legacyMatches) return { mode: 'legacy', keySource: 'legacy-upstream' }
  return null
}

/**
 * Return a new headers object without `authorization`, `x-api-key`, or
 * `x-goog-api-key` (any casing). Every other header is copied unchanged,
 * including array-valued headers such as split cookies. The input is not
 * mutated.
 */
export function stripCredentialHeaders(headers) {
  const result = {}
  if (headers === null || typeof headers !== 'object') return result
  for (const [name, value] of Object.entries(headers)) {
    if (CREDENTIAL_HEADER_NAMES.has(name.toLowerCase())) continue
    result[name] = value
  }
  return result
}

function isKeyParameterName(rawName) {
  if (rawName === 'key') return true
  try {
    return decodeURIComponent(rawName) === 'key'
  } catch {
    return false
  }
}

/**
 * Remove every `key` query parameter (including duplicates and percent-encoded
 * names that decode to `key`) while leaving all other parameters, their order,
 * and their raw encoding untouched. Returns `''` or a `?a=b` string.
 *
 * Only the parameter name is decoded for matching; values are never decoded,
 * so an encoded `&` inside another value cannot be mistaken for a separator.
 */
export function stripKeyFromSearch(search) {
  if (typeof search !== 'string' || search === '') return ''
  const raw = search.startsWith('?') ? search.slice(1) : search
  if (raw === '') return ''

  const kept = []
  for (const part of raw.split('&')) {
    const separator = part.indexOf('=')
    const rawName = separator === -1 ? part : part.slice(0, separator)
    if (isKeyParameterName(rawName)) continue
    kept.push(part)
  }

  return kept.length === 0 ? '' : `?${kept.join('&')}`
}

function normalizeUpstreamKey(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') {
    throw new Error('Invalid upstream key: must contain visible ASCII characters only')
  }
  const text = raw.trim()
  if (text === '') return null
  if (!VISIBLE_ASCII.test(text)) {
    throw new Error('Invalid upstream key: must contain visible ASCII characters only')
  }
  return text
}

/**
 * Strip every client credential carrier and set
 * `Authorization: Bearer <upstreamKey>`. A null/undefined/blank upstream key
 * leaves the headers stripped without an Authorization header; any other
 * invalid key throws without echoing the value (the effective upstream key is
 * validated by config loading, so this only guards caller mistakes and header
 * injection). The input is not mutated.
 */
export function withUpstreamAuthorization(headers, upstreamKey) {
  const result = stripCredentialHeaders(headers)
  const key = normalizeUpstreamKey(upstreamKey)
  if (key !== null) result.authorization = `Bearer ${key}`
  return result
}

/**
 * True only for the loopback address forms Node exposes for local sockets:
 * `127.0.0.1`, `::1`, and the IPv4-mapped `::ffff:127.0.0.1`.
 */
export function isLoopbackAddress(address) {
  return typeof address === 'string' && LOOPBACK_ADDRESSES.has(address)
}

function normalizeAddress(address) {
  if (typeof address !== 'string') return null
  const text = address.trim().toLowerCase()
  if (text === '') return null
  if (text.startsWith('::ffff:')) {
    const mapped = text.slice(7)
    if (isIP(mapped) === 4) return mapped
  }
  return text
}

function isPrivateIpv4(address) {
  const parts = address.split('.')
  if (parts.length !== 4) return false
  const octets = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false
    const value = Number(part)
    if (value < 0 || value > 255) return false
    octets.push(value)
  }
  const [a, b] = octets
  return (
    a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
  )
}

function isPrivateIpv6(address) {
  const first = address.split(':')[0]
  if (!/^[0-9a-f]{1,4}$/.test(first)) return false
  const value = Number.parseInt(first, 16)
  return (value & 0xfe00) === 0xfc00 || (value & 0xffc0) === 0xfe80
}

/**
 * True only for private/LAN IP literals: RFC 1918 IPv4, IPv4 link-local
 * (169.254/16), IPv6 ULA (fc00::/7), and IPv6 link-local (fe80::/10).
 * Loopback is excluded and IPv4-mapped IPv6 forms are normalized.
 */
export function isLanAddress(address) {
  const normalized = normalizeAddress(address)
  if (normalized === null || LOOPBACK_ADDRESSES.has(normalized)) return false
  const family = isIP(normalized)
  if (family === 4) return isPrivateIpv4(normalized)
  if (family === 6) return isPrivateIpv6(normalized)
  return false
}

/**
 * Parse a Host header value into `{ hostname, port }` when it names a loopback
 * hostname (`localhost`, `127.0.0.1`, `[::1]`; optional numeric port), or a
 * private/LAN IP literal when `allowLan` is set. Returns null for anything
 * else, including userinfo, paths, unbracketed IPv6, other loopback
 * addresses, hostnames in LAN mode, and out-of-range ports.
 */
function parseHostHeader(rawHost, { allowLan = false } = {}) {
  if (typeof rawHost !== 'string') return null
  const text = rawHost.trim().toLowerCase()
  if (text === '') return null

  let hostname
  let portText = null
  if (text.startsWith('[')) {
    const close = text.indexOf(']')
    if (close === -1) return null
    hostname = text.slice(0, close + 1)
    const rest = text.slice(close + 1)
    if (rest !== '') {
      if (!rest.startsWith(':')) return null
      portText = rest.slice(1)
    }
  } else {
    const firstColon = text.indexOf(':')
    if (firstColon !== -1) {
      if (text.indexOf(':', firstColon + 1) !== -1) return null
      hostname = text.slice(0, firstColon)
      portText = text.slice(firstColon + 1)
    } else {
      hostname = text
    }
  }

  let kind = null
  let address = null
  if (LOOPBACK_HOSTNAMES.has(hostname)) {
    kind = 'loopback'
  } else if (allowLan) {
    const bare = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname
    if (isLanAddress(bare)) {
      kind = 'lan'
      address = normalizeAddress(bare)
    }
  }
  if (kind === null) return null

  let port = null
  if (portText !== null) {
    if (!/^\d{1,5}$/.test(portText)) return null
    port = Number(portText)
    if (port < 1 || port > 65535) return null
  }

  return { hostname, port, kind, address }
}

/**
 * Admin access is loopback-only by default: the socket must come from a
 * loopback address and the request must carry a loopback `Host` header
 * (blocking DNS rebinding). With `allowLan`, private/LAN socket addresses are
 * also accepted when `Host` is a private IP literal; hostnames stay rejected
 * to keep DNS rebinding blocked. Any failure returns `{ ok: false, status:
 * 403, code: 'admin_forbidden' }`.
 */
export function checkAdminAccess({ remoteAddress, headers, allowLan = false } = {}) {
  const host = parseHostHeader(getHeaderString(headers, 'host'), { allowLan })
  if (host === null) {
    return { ok: false, status: 403, code: 'admin_forbidden' }
  }
  const remoteIsLoopback = isLoopbackAddress(remoteAddress)
  if (host.kind === 'loopback') {
    if (!remoteIsLoopback) {
      return { ok: false, status: 403, code: 'admin_forbidden' }
    }
    return { ok: true }
  }
  // LAN Host headers are only parsed when allowLan is true.
  if (!remoteIsLoopback && !isLanAddress(remoteAddress)) {
    return { ok: false, status: 403, code: 'admin_forbidden' }
  }
  return { ok: true }
}

function parseMediaType(rawContentType) {
  return rawContentType.split(';', 1)[0].trim().toLowerCase()
}

function originMatchesHost(originValue, hostValue, { allowLan = false } = {}) {
  if (typeof originValue !== 'string') return false
  const originText = originValue.trim()
  if (originText === '') return false

  const host = parseHostHeader(hostValue, { allowLan })
  if (host === null) return false

  let url
  try {
    url = new URL(originText)
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  if (url.username !== '' || url.password !== '') return false
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return false

  const originHostname = url.hostname.toLowerCase()
  if (originHostname !== host.hostname) return false

  const originPort = url.port === '' ? DEFAULT_HTTP_PORT : Number(url.port)
  const hostPort = host.port === null ? DEFAULT_HTTP_PORT : host.port
  return originPort === hostPort
}

/**
 * Guard an admin mutation. Requires `X-Requested-With: opencode-go-proxy`
 * (403 `admin_csrf_required`), `Content-Type: application/json` with optional
 * parameters (415 `admin_json_required`), and, when an `Origin` header is
 * present, an `http://` loopback or (when `allowLan` is set) private-LAN origin
 * whose host and effective port match the `Host` header (403
 * `admin_origin_mismatch`). An absent `Origin` is allowed; an empty or
 * malformed one is not. Mutations call this after `checkAdminAccess`.
 */
export function checkAdminMutation({ headers, allowLan = false } = {}) {
  const csrf = getHeaderString(headers, ADMIN_CSRF_HEADER)
  if (typeof csrf !== 'string' || csrf.trim() !== ADMIN_CSRF_VALUE) {
    return { ok: false, status: 403, code: 'admin_csrf_required' }
  }

  const contentType = getHeaderString(headers, 'content-type')
  if (
    typeof contentType !== 'string'
    || parseMediaType(contentType) !== ADMIN_JSON_MEDIA_TYPE
  ) {
    return { ok: false, status: 415, code: 'admin_json_required' }
  }

  const origin = getHeaderString(headers, 'origin')
  if (origin !== undefined) {
    const host = getHeaderString(headers, 'host')
    if (!originMatchesHost(origin, host, { allowLan })) {
      return { ok: false, status: 403, code: 'admin_origin_mismatch' }
    }
  }

  return { ok: true }
}
