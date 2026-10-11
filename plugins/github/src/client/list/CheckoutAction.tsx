import { createSignal, Show } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { Badge, IconButton } from '@gouda/ui/kit.tsx'
import type { ListedPull } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'
import { actionFailure, type ActionFailure } from '../pr/model.ts'

const FORK_REASON = "This comes from a fork, so Gouda can only show it here: origin can't push to the fork's branch."

/** A row's Check out in a new worktree, for an open pull request from the repo itself with no worktree yet. A fork's says why it can only be read. */
export function CheckoutAction(props: {
  api: GitHubApi
  projectId: string
  pull: ListedPull
  onCheckedOut(worktree: Worktree): void
  onFail(failure: ActionFailure): void
}) {
  const [busy, setBusy] = createSignal(false)
  const checkout = async () => {
    setBusy(true)
    try {
      props.onCheckedOut(await props.api.post<Worktree>(`/v1/projects/${encodeURIComponent(props.projectId)}/pulls/${props.pull.number}/checkout`, {}))
    } catch (error) {
      props.onFail(actionFailure(error))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={!props.pull.fork} fallback={<Badge tone="muted" title={FORK_REASON}>Fork</Badge>}>
      <Show when={props.pull.state === 'open' && !props.pull.worktreeId}>
        <IconButton icon="folder-plus" title="Check out in a new worktree" size={13} disabled={busy()} onClick={() => void checkout()} />
      </Show>
    </Show>
  )
}
