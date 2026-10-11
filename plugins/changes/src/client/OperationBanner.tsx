import { createSignal, For, Show } from 'solid-js'
import { GIT_OPERATION_LABELS, type GitOperation } from '@gouda/protocol/domain.ts'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import { Button, ConfirmButton, Icon } from '@gouda/ui/kit.tsx'
import type { ChangesApi } from './api.ts'
import { splitPath } from './model.ts'

type Verb = 'continue' | 'skip' | 'abort'

/**
 * An operation that stopped partway: the files still conflicted, each opening in the editor, Continue once none are,
 * Skip for a commit the resolution left empty, and Abort to go back to where it started. With no operation, as a
 * stash that conflicted leaves them, it's only the files to resolve.
 */
export function OperationBanner(props: {
  api: ChangesApi
  worktreeId: string
  operation: GitOperation | null
  /** How many files git counts as conflicted. */
  conflicted: number
  /** The conflicted files' paths. */
  files: string[]
  /** Whether the conflicts came from popping a stash, which git keeps until they're resolved. */
  stashKept?: boolean
  onOpen?(path: string): void
  onDone?(): void
}) {
  const [running, setRunning] = createSignal<Verb | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [empty, setEmpty] = createSignal(false)
  const title = () => (props.operation ? GIT_OPERATION_LABELS[props.operation].title : 'Conflicts')

  const run = async (verb: Verb) => {
    if (running()) return
    setRunning(verb)
    setError(null)
    setEmpty(false)
    try {
      await props.api.post(`/v1/worktrees/${props.worktreeId}/changes/${verb}`)
      props.onDone?.()
    } catch (e) {
      setError(messageOf(e))
      setEmpty(e instanceof ApiError && e.code === 'rebase_empty')
    } finally {
      setRunning(null)
    }
  }

  return (
    <div class="changes-operation" role="region" aria-label={title()}>
      <div class="changes-operation-head">
        <Icon name="alert" size={13} />
        <span class="changes-operation-title">{title()}</span>
        <span class="changes-operation-hint">
          {!props.operation ? 'Resolve them, then mark them resolved' : props.conflicted ? `${props.conflicted} conflicted` : 'Nothing is conflicted.'}
        </span>
        <Show when={props.operation}>
          {(operation) => (
            <div class="changes-operation-actions">
              <Button
                variant="filled"
                title={props.conflicted ? 'Resolve every conflict first.' : `git ${operation()} --continue`}
                disabled={running() != null || props.conflicted > 0}
                onClick={() => void run('continue')}
              >
                {running() === 'continue' ? 'Continuing…' : 'Continue'}
              </Button>
              <Show when={empty()}>
                <Button title={`git ${operation()} --skip`} disabled={running() != null} onClick={() => void run('skip')}>
                  {running() === 'skip' ? 'Skipping…' : 'Skip'}
                </Button>
              </Show>
              <ConfirmButton variant="quiet" confirmLabel={`Abort ${operation()}?`} title={`git ${operation()} --abort`} disabled={running() != null} onConfirm={() => void run('abort')}>
                {running() === 'abort' ? 'Aborting…' : 'Abort'}
              </ConfirmButton>
            </div>
          )}
        </Show>
      </div>
      <Show when={!props.operation && props.stashKept}>
        <div class="changes-operation-note">The stash is kept; drop it once resolved.</div>
      </Show>
      <Show when={props.files.length}>
        <div class="changes-operation-files">
          <For each={props.files}>
            {(path) => (
              <button type="button" class="changes-operation-file" title={`Open ${path} in the editor`} disabled={!props.onOpen} onClick={() => props.onOpen?.(path)}>
                <span class="changes-name">{splitPath(path).name}</span>
                <span class="changes-dir">{splitPath(path).dir}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={error()}>{(text) => <div class="changes-branch-error" role="alert">{text()}</div>}</Show>
    </div>
  )
}
