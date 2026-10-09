import { createSignal, type Accessor } from 'solid-js'
import type { SaveWorkflowDraft, WorkflowDraft } from '../../contract.ts'
import { errorText, type WorkflowsApi } from '../api.ts'

/** How long edits have to rest before they're kept as a draft. */
export const DRAFT_MS = 750

export type DraftKeeper = {
  /** Why the draft couldn't be kept, until it next is. */
  error: Accessor<string | null>
  /** The draft the service holds, if there is one. */
  load(): Promise<WorkflowDraft | null>
  /** Keeps the draft once the edits have rested. */
  later(): void
  /** Keeps the draft now: the edits while there are any, or none, deleting one that's no longer needed. */
  flush(): Promise<void>
  /** Stops a draft waiting to be kept and waits out one being written, so nothing outlives a save. */
  settle(): Promise<void>
  /** The service dropped the draft, as it does with a save. */
  dropped(): void
  dispose(): void
}

/** A workflow file's draft on the service, written one at a time and in order. `edits` is null while there are none to keep. */
export function createDraftKeeper(api: WorkflowsApi, path: string, edits: () => SaveWorkflowDraft | null): DraftKeeper {
  const [error, setError] = createSignal<string | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined
  // Whether the service holds a draft, so one that's no longer needed gets deleted.
  let stored = false
  let keeping: Promise<void> = Promise.resolve()

  const keep = async () => {
    try {
      const draft = edits()
      if (draft) {
        await api.put<WorkflowDraft>(path, draft)
        stored = true
      } else if (stored) {
        stored = false
        await api.del(path)
      }
      setError(null)
    } catch (failure) {
      setError(errorText(failure))
    }
  }
  const flush = () => {
    clearTimeout(timer)
    keeping = keeping.then(keep)
    return keeping
  }

  return {
    error,
    async load() {
      const draft = await api.get<WorkflowDraft | null>(path)
      stored = draft != null
      return draft
    },
    later() {
      clearTimeout(timer)
      timer = setTimeout(() => void flush(), DRAFT_MS)
    },
    flush,
    settle() {
      clearTimeout(timer)
      return keeping
    },
    dropped() {
      stored = false
    },
    dispose() {
      clearTimeout(timer)
    },
  }
}
