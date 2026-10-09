import { createEffect, createSignal, on, Show, type JSX } from 'solid-js'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { Button, Icon } from '@gouda/ui/kit.tsx'
import type { ChangesApi } from './api.ts'

function syncLabel(git: GitStatus): string {
  if (!git.upstream) return 'Not pushed'
  const parts = [git.ahead && `${git.ahead} ahead`, git.behind && `${git.behind} behind`].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'Up to date'
}

/** The worktree's branch, how it stands against its upstream, and Push, after any `actions` of its own. */
export function BranchBar(props: { api: ChangesApi; worktreeId: string; git: GitStatus; actions?: JSX.Element; onPushed?(): void }) {
  const [pushing, setPushing] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  createEffect(on(() => props.worktreeId, () => setError(null)))

  const canPush = () => !pushing() && (props.git.upstream == null || props.git.ahead > 0)
  const push = async () => {
    setPushing(true)
    setError(null)
    try {
      await props.api.post(`/v1/worktrees/${props.worktreeId}/changes/push`)
      props.onPushed?.()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setPushing(false)
    }
  }

  return (
    <div class="changes-bar">
      <div class="changes-branch">
        <Icon name="git-branch" size={12} stroke={2.2} />
        <Show when={props.git.branch} fallback={<span class="changes-branch-name">Detached HEAD</span>}>
          {(branch) => (
            <>
              <span class="changes-branch-name">{branch()}</span>
              <span class="changes-sync" title={props.git.upstream ? `Against ${props.git.upstream}` : 'No upstream yet'}>{syncLabel(props.git)}</span>
              <div class="changes-branch-actions">
                {props.actions}
                <Button icon="arrow-up" disabled={!canPush()} onClick={() => void push()}>{pushing() ? 'Pushing…' : 'Push'}</Button>
              </div>
            </>
          )}
        </Show>
      </div>
      <Show when={error()}>{(text) => <div class="changes-branch-error" role="alert">{text()}</div>}</Show>
    </div>
  )
}
