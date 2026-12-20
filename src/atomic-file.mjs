import { randomBytes } from 'node:crypto'
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const DEFAULT_FILE_MODE = 0o600

function isWritableContent(content) {
  return typeof content === 'string' || Buffer.isBuffer(content) || content instanceof Uint8Array
}

/**
 * Write a file by creating a sibling temp file with the requested mode and
 * renaming it over the destination. The rename replaces the destination in one
 * step, so readers never observe a partially written file.
 */
export function writeFileAtomic(filePath, content, { mode = DEFAULT_FILE_MODE } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('writeFileAtomic requires a non-empty filePath')
  }
  if (!isWritableContent(content)) {
    throw new TypeError('writeFileAtomic requires a string, Buffer, or Uint8Array')
  }
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
    throw new TypeError(`writeFileAtomic received an invalid mode: ${String(mode)}`)
  }

  const directory = path.dirname(filePath)
  mkdirSync(directory, { recursive: true })

  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )

  try {
    writeFileSync(tempPath, content, { mode })
    renameSync(tempPath, filePath)
  } catch (error) {
    try {
      unlinkSync(tempPath)
    } catch {
      // Best-effort cleanup; surface the original write/rename failure.
    }
    throw error
  }
}
