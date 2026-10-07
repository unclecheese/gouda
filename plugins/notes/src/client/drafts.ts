import type { NotesApi } from './api.ts'

type Edit = { value: string; revision: number }

/**
 * The edits to one note that the service hasn't acknowledged yet. Saves, deletes and include toggles
 * for the note run one at a time, and an acknowledgement clears only the edit it sent.
 */
export class NoteDraft {
  readonly #path: string
  #edits: { body?: Edit; title?: Edit } = {}
  #revision = 0
  #queue: Promise<unknown> = Promise.resolve()
  #operations = 0
  #readers = 0

  constructor(path: string) {
    this.#path = path
  }

  get body(): string | undefined {
    return this.#edits.body?.value
  }

  get title(): string | undefined {
    return this.#edits.title?.value
  }

  get dirty(): boolean {
    return !!(this.#edits.body || this.#edits.title)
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
    this.#edits[field] = { value, revision: ++this.#revision }
    drafts.set(this.#path, this)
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

  /** Sends the outstanding edits. An empty title is held back rather than sent. */
  save(api: NotesApi): Promise<{ error: string; sent: boolean }> {
    return this.run(async () => {
      let error = ''
      let sent = false
      for (const field of ['body', 'title'] as const) {
        const edit = this.#edits[field]
        if (!edit || (field === 'title' && !edit.value.trim())) continue
        try {
          if (field === 'body') await api.patch(this.#path, { body: edit.value })
          else await api.post(`${this.#path}/title`, { title: edit.value.trim() })
          sent = true
          if (this.#edits[field]?.revision === edit.revision) delete this.#edits[field]
        } catch (failure) {
          error = failure instanceof Error ? failure.message : String(failure)
        }
      }
      return { error, sent }
    })
  }

  discard(): void {
    this.#edits = {}
    this.#evict()
  }
}

const drafts = new Map<string, NoteDraft>()

/** One draft per note, so reopening a note finds the edits it was left with. */
export function noteDraft(path: string): NoteDraft {
  return drafts.get(path) ?? new NoteDraft(path)
}
