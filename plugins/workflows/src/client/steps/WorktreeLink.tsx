import { Show } from 'solid-js'
import type { HostNavigation } from './bodies.ts'

/** A worktree by name, which goes there when the host can take you. */
export function WorktreeLink(props: { worktreeId: string; navigation: HostNavigation }) {
  const label = () => props.navigation.worktreeName?.(props.worktreeId) ?? 'its own worktree'
  return (
    <Show when={props.navigation.openWorktree} fallback={<span class="workflows-worktree">{label()}</span>}>
      {(open) => <button type="button" class="link-button workflows-worktree" title="Go to the worktree" onClick={() => open()(props.worktreeId)}>{label()}</button>}
    </Show>
  )
}
