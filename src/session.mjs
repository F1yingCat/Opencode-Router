import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const SESSION_HEADER = 'x-opencode-session'

const SESSION_SOURCES = [
  SESSION_HEADER,
  'x-deepseek-harness-session-id',
  'x-session-id',
  'x-session',
  'session-id',
  'x-claude-code-session-id',
  'x-codex-session-id',
]

const VALID_SESSION = /^[\x21-\x7E]{1,200}$/

function validSessionValue(value) {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return VALID_SESSION.test(trimmed) ? trimmed : null
}

export function resolveSessionId(headers = {}, fallbackSessionId) {
  const normalized = new Map()
  for (const [name, value] of Object.entries(headers)) {
    normalized.set(name.toLowerCase(), value)
  }

  for (const source of SESSION_SOURCES) {
    const value = validSessionValue(normalized.get(source))
    if (value !== null) return value
  }

  return fallbackSessionId
}

export function createSessionStore({ filePath }) {
  return {
    load() {
      try {
        const existing = validSessionValue(readFileSync(filePath, 'utf8'))
        if (existing !== null) return existing
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }

      const generated = `ses_${randomUUID().replaceAll('-', '')}`
      mkdirSync(path.dirname(filePath), { recursive: true })
      writeFileSync(filePath, `${generated}\n`, { mode: 0o600 })
      return generated
    },
  }
}
