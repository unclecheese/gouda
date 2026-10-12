// Images from tool calls, kept as files named by the sha256 of their bytes, so a transcript row carries
// only the name. One file serves every worktree that showed it, and goes with the last of them. Each image and
// each worktree's total are capped, and past the total the worktree's oldest images go.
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

export type ImageLimits = { maxBytes: number; maxWorktreeBytes: number }

export const IMAGE_LIMITS: ImageLimits = { maxBytes: 10 * 1024 * 1024, maxWorktreeBytes: 100 * 1024 * 1024 }

export class Attachments {
  readonly #db: Database
  readonly #dir: string
  readonly #limits: ImageLimits

  constructor(db: Database, dataDir: string, limits: Partial<ImageLimits> = {}) {
    this.#db = db
    this.#dir = join(dataDir, 'agents', 'images')
    this.#limits = { ...IMAGE_LIMITS, ...limits }
    mkdirSync(this.#dir, { recursive: true })
  }

  /** Keeps an image a call in the worktree showed, or returns null for one the transcript doesn't show or that's too big. */
  save(worktreeId: string, image: ImageBlock): AgentToolImage | null {
    if (!SHOWN.has(image.mimeType)) return null
    const bytes = Buffer.from(image.data, 'base64')
    if (!bytes.length || bytes.length > this.#limits.maxBytes) return null
    const id = createHash('sha256').update(bytes).digest('hex')
    this.#db.transaction(() => {
      this.#db.run('INSERT OR IGNORE INTO images (id, worktree_id, mime_type, bytes) VALUES (?, ?, ?, ?)', id, worktreeId, image.mimeType, bytes.length)
      const file = join(this.#dir, id)
      if (!existsSync(file)) {
        const partial = `${file}.${randomUUID()}`
        writeFileSync(partial, bytes)
        renameSync(partial, file)
      }
      this.#trim(worktreeId)
    })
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
    this.#db.transaction(() => {
      const ids = this.#db.all<{ id: string }>('SELECT id FROM images WHERE worktree_id = ?', worktreeId).map((row) => row.id)
      this.#db.run('DELETE FROM images WHERE worktree_id = ?', worktreeId)
      this.#unlink(ids)
    })
  }

  /** Drops the worktree's oldest images until its total fits. */
  #trim(worktreeId: string): void {
    const rows = this.#db.all<{ id: string; bytes: number }>('SELECT id, bytes FROM images WHERE worktree_id = ? ORDER BY rowid DESC', worktreeId)
    let total = 0
    const dropped = rows.filter((row) => (total += row.bytes) > this.#limits.maxWorktreeBytes).map((row) => row.id)
    for (const id of dropped) this.#db.run('DELETE FROM images WHERE id = ? AND worktree_id = ?', id, worktreeId)
    this.#unlink(dropped)
  }

  /** Deletes the files of `ids` no worktree's row names any more. */
  #unlink(ids: string[]): void {
    for (const id of ids) {
      if (!this.#db.get('SELECT 1 FROM images WHERE id = ?', id)) rmSync(join(this.#dir, id), { force: true })
    }
  }
}
