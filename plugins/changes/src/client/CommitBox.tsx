import { createEffect, createSignal, on, Show } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Button, Kbd } from '@gouda/ui/kit.tsx'
import type { ChangesApi } from './api.ts'
import { readDraft, writeDraft } from './draft.ts'

export type CommitRequest = { message: string; all: boolean; amend: boolean }

/**
 * The commit message, kept as a draft per worktree, and the button that commits it. With nothing staged it commits
 * everything; with Amend on it folds what's staged into the last commit, or rewords it when nothing is.
 */
export function CommitBox(props: {
  api: ChangesApi
  worktreeId: string
  /** How many files are staged, and how many have changed at all. */
  staged: number
  changed: number
  disabled: boolean
  /** Commits, throwing when git refuses, such as a hook saying why. */
  onCommit(request: CommitRequest): Promise<void>
}) {
  const [message, setMessage] = createSignal(readDraft(props.worktreeId))
  const [amend, setAmend] = createSignal(false)
  const [committing, setCommitting] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const edit = (text: string) => {
    setMessage(text)
    writeDraft(props.worktreeId, text)
  }

  createEffect(on(() => props.worktreeId, (worktreeId) => {
    setMessage(readDraft(worktreeId))
    setAmend(false)
    setError(null)
  }, { defer: true }))

  // Fills only an empty box, checked again once the message arrives so typing in the meantime wins.
  const toggleAmend = async (on: boolean) => {
    setAmend(on)
    if (!on || message().trim()) return
    const worktreeId = props.worktreeId
    try {
      const head = await props.api.get<{ message: string }>(`/v1/worktrees/${worktreeId}/changes/head`)
      if (amend() && worktreeId === props.worktreeId && !message().trim()) edit(head.message)
    } catch (e) {
      setError(messageOf(e))
    }
  }

  const commitAll = () => !amend() && props.staged === 0
  const canCommit = () => !props.disabled && !committing() && message().trim().length > 0 && (amend() || props.changed > 0)
  const commit = async () => {
    if (!canCommit()) return
    const worktreeId = props.worktreeId
    setCommitting(true)
    setError(null)
    try {
      await props.onCommit({ message: message(), all: commitAll(), amend: amend() })
      writeDraft(worktreeId, '')
      if (worktreeId === props.worktreeId) {
        setMessage('')
        setAmend(false)
      }
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setCommitting(false)
    }
  }

  const hint = () => {
    if (amend()) return props.staged ? `amends with ${props.staged} staged` : 'rewords the last commit'
    return commitAll() ? 'stages everything' : `${props.staged} staged`
  }

  return (
    <div class="changes-commit">
      <textarea
        class="changes-message"
        placeholder="Commit message"
        rows={3}
        value={message()}
        onInput={(e) => edit(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && e.metaKey) {
            e.preventDefault()
            void commit()
          }
        }}
      />
      <Show when={error()}>{(text) => <div class="changes-commit-error" role="alert">{text()}</div>}</Show>
      <div class="changes-commit-row">
        <span class="changes-hint"><Kbd>⌘⏎</Kbd> {hint()}</span>
        <div class="changes-commit-actions">
          <label class="g-check changes-amend">
            <input type="checkbox" checked={amend()} onChange={(e) => void toggleAmend(e.currentTarget.checked)} />
            Amend
          </label>
          <Button variant="filled" icon="git-commit" disabled={!canCommit()} onClick={() => void commit()}>
            {amend() ? 'amend' : commitAll() ? 'commit all' : 'commit'}
          </Button>
        </div>
      </div>
    </div>
  )
}
