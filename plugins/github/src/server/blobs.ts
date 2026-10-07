import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Text kept on disk under its own hash, or under a git blob sha, so the same content is stored once. */
export class BlobStore {
  readonly #dir: string

  constructor(dir: string) {
    this.#dir = dir
    mkdirSync(dir, { recursive: true })
  }

  /** Stores text under its sha-256 and returns that key. */
  put(text: string): string {
    const key = createHash('sha256').update(text).digest('hex')
    this.set(key, text)
    return key
  }

  set(key: string, text: string): void {
    const file = join(this.#dir, key)
    if (existsSync(file)) return
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, text)
    renameSync(temp, file)
  }

  get(key: string): string | null {
    const file = join(this.#dir, key)
    return existsSync(file) ? readFileSync(file, 'utf8') : null
  }
}
