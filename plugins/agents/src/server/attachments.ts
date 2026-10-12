// Images from tool calls, kept as files named by the sha256 of their bytes, so a transcript row carries
// only the name. One file serves every worktree that showed it, and goes with the last of them.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Database } from '@gouda/server/db.ts'
import type { AgentToolImage } from '../contract/events.ts'

/** What the transcript shows: raster images a renderer decodes on its own, never script-bearing SVG. */
const SHOWN = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const ID = /^[0-9a-f]{64}$/

/** An image as a tool result carries it, its bytes in base64. */
export type ImageBlock = { data: string; mimeType: string }

export class Attachments {
  readonly #db: Database
  readonly #dir: string

  constructor(db: Database, dataDir: string) {
    this.#db = db
    this.#dir = join(dataDir, 'agents', 'images')
    mkdirSync(this.#dir, { recursive: true })
  }

  /** Keeps an image a call in the worktree showed, or returns null for one the transcript doesn't show. */
  save(worktreeId: string, image: ImageBlock): AgentToolImage | null {
    if (!SHOWN.has(image.mimeType)) return null
    const bytes = Buffer.from(image.data, 'base64')
    if (!bytes.length) return null
    const id = createHash('sha256').update(bytes).digest('hex')
    const file = join(this.#dir, id)
    if (!existsSync(file)) {
      const partial = `${file}.${randomUUID()}`
      writeFileSync(partial, bytes)
      renameSync(partial, file)
    }
    this.#db.run('INSERT OR IGNORE INTO images (id, worktree_id, mime_type) VALUES (?, ?, ?)', id, worktreeId, image.mimeType)
    return { id, mimeType: image.mimeType }
  }

  read(id: string): { bytes: Buffer; mimeType: string } | null {
    if (!ID.test(id)) return null
    const row = this.#db.get<{ mime_type: string }>('SELECT mime_type FROM images WHERE id = ? LIMIT 1', id)
    if (!row) return null
    try {
      return { bytes: readFileSync(join(this.#dir, id)), mimeType: row.mime_type }
    } catch {
      return null
    }
  }

  deleteForWorktree(worktreeId: string): void {
    const ids = this.#db.all<{ id: string }>('SELECT id FROM images WHERE worktree_id = ?', worktreeId).map((row) => row.id)
    this.#db.run('DELETE FROM images WHERE worktree_id = ?', worktreeId)
    for (const id of ids) {
      if (!this.#db.get('SELECT 1 FROM images WHERE id = ?', id)) rmSync(join(this.#dir, id), { force: true })
    }
  }
}
