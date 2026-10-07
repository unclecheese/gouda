// Adapted from acorn's noteDrafts.ts: edits the service hasn't acknowledged are kept in local storage,
// so a failed save or a reload doesn't lose them. Nothing retries in the background; the next save does.
import type { NotesApi } from './api.ts'

type Edit = { value: string; revision: number }
type Recovery = { body?: Edit; title?: Edit; error?: string }

const KEY_PREFIX = 'gouda.notes.draft.'
const RECOVERY_MS = 250

const readRecovery = (key: string): Recovery => {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null') as Recovery | null
    const valid = (edit: Edit | undefined) => !edit || (typeof edit.value === 'string' && Number.isSafeInteger(edit.revision) && edit.revision > 0)
    return saved && valid(saved.body) && valid(saved.title) ? saved : {}
  } catch {
    return {}
  }
}

/**
 * The edits to one note that the service hasn't acknowledged yet. Saves, deletes and include toggles
 * for the note run one at a time, and an acknowledgement clears only the edit it sent.
 */
export class NoteDraft {
  readonly #path: string
  readonly #key: string
  #recovery: Recovery
  #revision: number
  #acknowledged = { body: 0, title: 0 }
  #recoveryTimer: ReturnType<typeof setTimeout> | undefined
  #pendingSave: Promise<{ error: string; sent: boolean }> | undefined
  #saveRequested = false
  #queue: Promise<unknown> = Promise.resolve()
  #operations = 0
  #readers = 0

  constructor(path: string) {
    this.#path = path
    this.#key = KEY_PREFIX + path
    this.#recovery = readRecovery(this.#key)
    this.#revision = Math.max(this.#recovery.body?.revision ?? 0, this.#recovery.title?.revision ?? 0)
  }

  get body(): string | undefined {
    return this.#recovery.body?.value
  }

  get title(): string | undefined {
    return this.#recovery.title?.value
  }

  get error(): string {
    return this.#recovery.error ?? ''
  }

  get dirty(): boolean {
    return !!(this.#recovery.body || this.#recovery.title)
  }

  /** Keeps the draft registered while the view holds it; the returned function lets go. */
  retain(): () => void {
    this.#readers++
    drafts.set(this.#path, this)
    let released = false
    return () => {
      if (released) return
      released = true
      this.#readers--
      this.#evict()
    }
  }

  edit(field: 'body' | 'title', value: string): void {
    this.#recovery[field] = { value, revision: ++this.#revision }
    drafts.set(this.#path, this)
    this.#recoveryTimer ??= setTimeout(() => this.flushRecovery(), RECOVERY_MS)
  }

  flushRecovery(): void {
    clearTimeout(this.#recoveryTimer)
    this.#recoveryTimer = undefined
    try {
      if (this.dirty || this.#recovery.error) localStorage.setItem(this.#key, JSON.stringify(this.#recovery))
      else localStorage.removeItem(this.#key)
    } catch {
      // Without storage, unsaved edits only last as long as the app.
    }
    this.#evict()
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    this.#operations++
    drafts.set(this.#path, this)
    const next = this.#queue.then(operation).finally(() => {
      this.#operations--
      this.#evict()
    })
    this.#queue = next.catch(() => {})
    return next
  }

  #evict(): void {
    if (!this.dirty && !this.#operations && !this.#readers && drafts.get(this.#path) === this) drafts.delete(this.#path)
  }

  /**
   * Sends the outstanding edits. One write is in flight at a time; asking again while it runs queues a
   * single follow-up that sends whatever is newest. An empty title is held back rather than sent.
   */
  save(api: NotesApi): Promise<{ error: string; sent: boolean }> {
    this.#saveRequested = true
    if (this.#pendingSave) return this.#pendingSave
    this.#pendingSave = this.run(async () => {
      let error = ''
      let sent = false
      try {
        while (this.#saveRequested) {
          this.#saveRequested = false
          const edits = { body: this.#recovery.body, title: this.#recovery.title }
          error = ''
          for (const field of ['body', 'title'] as const) {
            const edit = edits[field]
            if (!edit || (field === 'title' && !edit.value.trim()) || edit.revision <= this.#acknowledged[field]) continue
            try {
              if (field === 'body') await api.patch(this.#path, { body: edit.value })
              else await api.post(`${this.#path}/title`, { title: edit.value.trim() })
              sent = true
              this.#acknowledged[field] = edit.revision
              if (this.#recovery[field]?.revision === edit.revision) delete this.#recovery[field]
            } catch (failure) {
              error = failure instanceof Error ? failure.message : String(failure)
            }
            this.#recovery.error = error || undefined
            this.flushRecovery()
          }
        }
        return { error, sent }
      } finally {
        this.#pendingSave = undefined
      }
    })
    return this.#pendingSave
  }

  discard(): void {
    this.#recovery = {}
    this.flushRecovery()
  }
}

const drafts = new Map<string, NoteDraft>()

/** One draft per note, so reopening a note finds the edits it was left with. */
export function noteDraft(path: string): NoteDraft {
  return drafts.get(path) ?? new NoteDraft(path)
}
