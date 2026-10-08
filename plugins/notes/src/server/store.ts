// Notes are plain Markdown files with a frontmatter block, written atomically (temp file, then rename). The last writer wins.
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { badRequest, HttpError, notFound } from '@gouda/server/http.ts'
import { SCRATCHPAD_SLUG, type Note, type NoteAuthor, type NoteKind, type NoteLocation, type NoteSummary } from '../contract/notes.ts'

type NoteMeta = Omit<Note, 'slug' | 'body'>

/** What a note started by appending to it is made with. */
export type NoteInit = { title: string; author: NoteAuthor; kind?: NoteKind; originSessionId?: string }

/** Who replaces a note's body on someone's behalf. The note becomes theirs, and starts with `title` (or its slug) if it doesn't exist yet. */
export type NoteWriter = { author: NoteAuthor; originSessionId?: string; title?: string }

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

export class NotesStore {
  readonly #root: string
  readonly #changed: (location: NoteLocation) => void
  // Writes that read the file first, chained per file so one can't drop another's change.
  readonly #pending = new Map<string, Promise<unknown>>()

  constructor(root: string, changed: (location: NoteLocation) => void) {
    this.#root = root
    this.#changed = changed
  }

  #dirKey(location: NoteLocation): string[] {
    if (location.scope === 'global') return ['global']
    const key = location.scope === 'project' ? location.projectId : location.worktreeId
    if (!isValidDirKey(key)) throw badRequest('invalid_location', `That isn't a valid ${location.scope} id.`)
    return [location.scope, key]
  }

  #dir(location: NoteLocation): string {
    return join(this.#root, ...this.#dirKey(location))
  }

  #file(location: NoteLocation, slug: string): string {
    if (!isValidSlug(slug)) throw badRequest('invalid_slug', "That isn't a valid note name.")
    return join(this.#dir(location), `${slug}.md`)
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

  async #load(location: NoteLocation, slug: string): Promise<{ file: string; meta: NoteMeta; body: string }> {
    const file = this.#file(location, slug)
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text == null) throw notFound('Note')
    return { file, ...parseNote(text, slug) }
  }

  async #loadIfAny(location: NoteLocation, slug: string): Promise<{ file: string; meta: NoteMeta; body: string } | null> {
    try {
      return await this.#load(location, slug)
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null
      throw error
    }
  }

  #fresh(location: NoteLocation, init: NoteInit): NoteMeta {
    return {
      title: init.title,
      author: init.author,
      kind: init.kind ?? 'scratch',
      originSessionId: init.originSessionId ?? null,
      originWorktreeId: location.scope === 'worktree' ? location.worktreeId : null,
      included: true,
      createdAt: Date.now(),
    }
  }

  async list(location: NoteLocation): Promise<NoteSummary[]> {
    const dir = this.#dir(location)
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

  async read(location: NoteLocation, slug: string): Promise<Note> {
    const { meta, body } = await this.#load(location, slug)
    return { slug, body, ...meta }
  }

  /** `scratchpad` takes the reserved slug, or hands back the scratchpad that already exists. */
  async create(location: NoteLocation, title: string, options: { scratchpad?: boolean } = {}): Promise<{ slug: string }> {
    const existing = new Set((await this.list(location)).map((n) => n.slug))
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
      originWorktreeId: location.scope === 'worktree' ? location.worktreeId : null,
      included: true,
      createdAt: Date.now(),
    }
    await this.#write(this.#file(location, slug), serializeNote(meta, ''))
    this.#changed(location)
    return { slug }
  }

  async write(location: NoteLocation, slug: string, body: string, writer?: NoteWriter): Promise<void> {
    const file = this.#file(location, slug)
    await this.#serial(file, async () => {
      if (!writer) {
        const { meta } = await this.#load(location, slug)
        return this.#write(file, serializeNote(meta, body))
      }
      const existing = await this.#loadIfAny(location, slug)
      const meta = existing
        ? { ...existing.meta, title: writer.title ?? existing.meta.title, author: writer.author, originSessionId: writer.originSessionId ?? null }
        : this.#fresh(location, { ...writer, title: writer.title ?? slug })
      await this.#write(file, serializeNote(meta, body))
    })
    this.#changed(location)
  }

  /** Adds `text` as the note's last paragraph, starting the note with `init` if there isn't one. */
  async append(location: NoteLocation, slug: string, text: string, init: NoteInit): Promise<void> {
    const file = this.#file(location, slug)
    await this.#serial(file, async () => {
      const existing = await this.#loadIfAny(location, slug)
      const meta = existing?.meta ?? this.#fresh(location, init)
      const before = existing?.body.trim() ? existing.body.replace(/\n*$/, '\n\n') : ''
      await this.#write(file, serializeNote(meta, before + text.replace(/\n*$/, '\n')))
    })
    this.#changed(location)
  }

  /** Whether the note is handed to Claude. Only an opt-out is written to the file. */
  async setIncluded(location: NoteLocation, slug: string, included: boolean): Promise<void> {
    await this.#serial(this.#file(location, slug), async () => {
      const { file, meta, body } = await this.#load(location, slug)
      await this.#write(file, serializeNote({ ...meta, included }, body))
    })
    this.#changed(location)
  }

  /** The slug never changes, so links to the note keep working. */
  async setTitle(location: NoteLocation, slug: string, title: string): Promise<void> {
    await this.#serial(this.#file(location, slug), async () => {
      const { file, meta, body } = await this.#load(location, slug)
      await this.#write(file, serializeNote({ ...meta, title }, body))
    })
    this.#changed(location)
  }

  async remove(location: NoteLocation, slug: string): Promise<void> {
    await unlink(this.#file(location, slug)).catch(() => {})
    this.#changed(location)
  }

  /** Drops every note in a worktree or project. */
  async clear(location: NoteLocation): Promise<void> {
    await rm(join(this.#root, ...this.#dirKey(location)), { recursive: true, force: true })
    this.#changed(location)
  }
}
