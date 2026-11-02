// Notes are plain Markdown files with a frontmatter block, written atomically (temp file, then rename). The last writer wins.
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { badRequest, HttpError, notFound } from '@gouda/server/http.ts'
import { SCRATCHPAD_SLUG, type Note, type NoteAuthor, type NoteKind, type NoteSummary } from '../contract/notes.ts'

type NoteMeta = Omit<Note, 'slug' | 'body'>

/** Who writes to a note on someone's behalf, and the `title` (or its slug) and `kind` it starts with if it doesn't exist yet. */
export type NoteWriter = { author: NoteAuthor; originSessionId?: string; title?: string; kind?: NoteKind }

const AUTHORS: readonly NoteAuthor[] = ['user', 'agent', 'claude', 'workflow']
const KINDS: readonly NoteKind[] = ['scratch', 'plan', 'finding', 'handoff']

/** A safe file name: no separators, no traversal, no dotfiles. */
export const isValidSlug = (slug: string): boolean => /^[a-z0-9][a-z0-9._-]*$/i.test(slug) && !slug.includes('..')
const isValidDirKey = (key: string): boolean => /^[A-Za-z0-9_-]+$/.test(key)

export const slugifyTitle = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 60) || 'note'

export function serializeNote(meta: NoteMeta, body: string): string {
  const lines = [
    '---',
    `title: ${meta.title.replace(/\s+/g, ' ').trim()}`,
    `author: ${meta.author}`,
    `kind: ${meta.kind}`,
    ...(meta.originSessionId ? [`originSessionId: ${meta.originSessionId}`] : []),
    ...(meta.originWorktreeId ? [`originWorktreeId: ${meta.originWorktreeId}`] : []),
    ...(meta.included ? [] : ['included: false']),
    `createdAt: ${meta.createdAt}`,
    '---',
    '',
  ]
  return lines.join('\n') + body
}

export function parseNote(text: string, slug: string): { meta: NoteMeta; body: string } {
  let body = text
  const fields: Record<string, string> = {}
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4)
    if (end > 0) {
      for (const line of text.slice(4, end).split('\n')) {
        const i = line.indexOf(':')
        if (i > 0) fields[line.slice(0, i).trim()] = line.slice(i + 1).trim()
      }
      body = text.slice(end + 4).replace(/^\n/, '')
    }
  }
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim()
  return {
    meta: {
      title: fields.title || heading || slug,
      author: AUTHORS.includes(fields.author as NoteAuthor) ? (fields.author as NoteAuthor) : 'user',
      kind: KINDS.includes(fields.kind as NoteKind) ? (fields.kind as NoteKind) : 'scratch',
      originSessionId: fields.originSessionId || null,
      originWorktreeId: fields.originWorktreeId || null,
      included: fields.included !== 'false',
      createdAt: Number(fields.createdAt) || 0,
    },
    body,
  }
}

/** Each worktree's notes, in a folder of its own. */
export class NotesStore {
  readonly #root: string
  readonly #changed: (worktreeId: string) => void
  // Writes that read the file first, chained per file so one can't drop another's change.
  readonly #pending = new Map<string, Promise<unknown>>()

  constructor(root: string, changed: (worktreeId: string) => void) {
    this.#root = root
    this.#changed = changed
  }

  /** The folder a worktree's notes are in. */
  dir(worktreeId: string): string {
    if (!isValidDirKey(worktreeId)) throw badRequest('invalid_location', "That isn't a valid worktree id.")
    return join(this.#root, 'worktree', worktreeId)
  }

  #file(worktreeId: string, slug: string): string {
    if (!isValidSlug(slug)) throw badRequest('invalid_slug', "That isn't a valid note name.")
    return join(this.dir(worktreeId), `${slug}.md`)
  }

  async #write(file: string, text: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, text, 'utf8')
    try {
      await rename(tmp, file)
    } catch (error) {
      await unlink(tmp).catch(() => {})
      throw error
    }
  }

  #serial<T>(file: string, change: () => Promise<T>): Promise<T> {
    const next = (this.#pending.get(file) ?? Promise.resolve()).then(change)
    const settled = next.catch(() => {})
    this.#pending.set(file, settled)
    void settled.then(() => {
      if (this.#pending.get(file) === settled) this.#pending.delete(file)
    })
    return next
  }

  async #load(worktreeId: string, slug: string): Promise<{ file: string; meta: NoteMeta; body: string }> {
    const file = this.#file(worktreeId, slug)
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text == null) throw notFound('Note')
    return { file, ...parseNote(text, slug) }
  }

  async #loadIfAny(worktreeId: string, slug: string): Promise<{ file: string; meta: NoteMeta; body: string } | null> {
    try {
      return await this.#load(worktreeId, slug)
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null
      throw error
    }
  }

  #fresh(worktreeId: string, slug: string, writer: NoteWriter): NoteMeta {
    return {
      title: writer.title ?? slug,
      author: writer.author,
      kind: writer.kind ?? 'scratch',
      originSessionId: writer.originSessionId ?? null,
      originWorktreeId: worktreeId,
      included: true,
      createdAt: Date.now(),
    }
  }

  async list(worktreeId: string): Promise<NoteSummary[]> {
    const dir = this.dir(worktreeId)
    const out: NoteSummary[] = []
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const slug = name.slice(0, -3)
      if (!name.endsWith('.md') || !isValidSlug(slug)) continue
      try {
        const file = join(dir, name)
        const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
        const { meta } = parseNote(text, slug)
        out.push({ slug, title: meta.title, author: meta.author, kind: meta.kind, included: meta.included, updatedAt: info.mtimeMs })
      } catch {
        // An unreadable file is left out rather than breaking the list.
      }
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async read(worktreeId: string, slug: string): Promise<Note> {
    const { meta, body } = await this.#load(worktreeId, slug)
    return { slug, body, ...meta }
  }

  /** `scratchpad` takes the reserved slug, or hands back the scratchpad that already exists. */
  async create(worktreeId: string, title: string, options: { scratchpad?: boolean } = {}): Promise<{ slug: string }> {
    const existing = new Set((await this.list(worktreeId)).map((n) => n.slug))
    let slug = SCRATCHPAD_SLUG
    if (options.scratchpad) {
      if (existing.has(slug)) return { slug }
    } else {
      existing.add(SCRATCHPAD_SLUG)
      const base = slugifyTitle(title)
      slug = base
      for (let i = 2; existing.has(slug); i++) slug = `${base}-${i}`
    }
    const meta: NoteMeta = {
      title: title.trim() || slug,
      author: 'user',
      kind: 'scratch',
      originSessionId: null,
      originWorktreeId: worktreeId,
      included: true,
      createdAt: Date.now(),
    }
    await this.#write(this.#file(worktreeId, slug), serializeNote(meta, ''))
    this.#changed(worktreeId)
    return { slug }
  }

  async write(worktreeId: string, slug: string, body: string, writer?: NoteWriter): Promise<void> {
    const file = this.#file(worktreeId, slug)
    await this.#serial(file, async () => {
      if (!writer) {
        const { meta } = await this.#load(worktreeId, slug)
        return this.#write(file, serializeNote(meta, body))
      }
      const existing = await this.#loadIfAny(worktreeId, slug)
      const meta = existing
        ? { ...existing.meta, title: writer.title ?? existing.meta.title, author: writer.author, originSessionId: writer.originSessionId ?? null }
        : this.#fresh(worktreeId, slug, writer)
      await this.#write(file, serializeNote(meta, body))
    })
    this.#changed(worktreeId)
  }

  /** Adds `text` as the note's last paragraph, starting the note as `writer`'s if there isn't one. */
  async append(worktreeId: string, slug: string, text: string, writer: NoteWriter): Promise<void> {
    const file = this.#file(worktreeId, slug)
    await this.#serial(file, async () => {
      const existing = await this.#loadIfAny(worktreeId, slug)
      const meta = existing?.meta ?? this.#fresh(worktreeId, slug, writer)
      const before = existing?.body.trim() ? existing.body.replace(/\n*$/, '\n\n') : ''
      await this.#write(file, serializeNote(meta, before + text.replace(/\n*$/, '\n')))
    })
    this.#changed(worktreeId)
  }

  /** Whether the note is handed to Claude. Only an opt-out is written to the file. */
  async setIncluded(worktreeId: string, slug: string, included: boolean): Promise<void> {
    await this.#serial(this.#file(worktreeId, slug), async () => {
      const { file, meta, body } = await this.#load(worktreeId, slug)
      await this.#write(file, serializeNote({ ...meta, included }, body))
    })
    this.#changed(worktreeId)
  }

  /** The slug never changes, so links to the note keep working. */
  async setTitle(worktreeId: string, slug: string, title: string): Promise<void> {
    await this.#serial(this.#file(worktreeId, slug), async () => {
      const { file, meta, body } = await this.#load(worktreeId, slug)
      await this.#write(file, serializeNote({ ...meta, title }, body))
    })
    this.#changed(worktreeId)
  }

  async remove(worktreeId: string, slug: string): Promise<void> {
    await unlink(this.#file(worktreeId, slug)).catch(() => {})
    this.#changed(worktreeId)
  }

  /** Removes, from every worktree, the notes of `kind` set aside and untouched since before `before`. */
  async removeSetAside(kind: NoteKind, before: number): Promise<void> {
    for (const worktreeId of await readdir(join(this.#root, 'worktree')).catch(() => [] as string[])) {
      if (!isValidDirKey(worktreeId)) continue
      for (const note of await this.list(worktreeId)) {
        if (note.kind === kind && !note.included && note.updatedAt < before) await this.remove(worktreeId, note.slug)
      }
    }
  }

  /** Drops every note in a worktree. */
  async clear(worktreeId: string): Promise<void> {
    await rm(this.dir(worktreeId), { recursive: true, force: true })
    this.#changed(worktreeId)
  }
}
