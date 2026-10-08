import { Show } from 'solid-js'

/** A worktree by name, which goes there when the host can take you. */
export function WorktreeLink(props: { worktreeId: string; name?(worktreeId: string): string | undefined; open?(worktreeId: string): void }) {
  const label = () => props.name?.(props.worktreeId) ?? 'its own worktree'
  return (
    <Show when={props.open} fallback={<span class="workflows-worktree">{label()}</span>}>
      {(open) => <button type="button" class="workflows-link workflows-worktree" title="Go to the worktree" onClick={() => open()(props.worktreeId)}>{label()}</button>}
    </Show>
  )
}
