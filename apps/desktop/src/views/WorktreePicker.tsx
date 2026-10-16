import { createMemo, Show } from 'solid-js'
import { Icon } from '@gouda/ui/kit.tsx'
import { SearchPicker } from './SearchPicker.tsx'
import { relativeTime } from './time.ts'

export type FreeBranch = { branch: string; remote: string | null; updatedAt: number }
export type Pick = { kind: 'existing'; path: string; branch: string } | { kind: 'branch'; branch: string; remote: string | null; updatedAt: number }

/**
 * One search over the worktrees git has that Gouda doesn't, and the branches with no worktree at all, each found by the
 * number of its open pull request too.
 */
export function WorktreePicker(props: {
  worktrees: Array<{ path: string; branch: string }>
  branches: FreeBranch[]
  /** Open pull requests' numbers, by head branch. */
  pulls?: ReadonlyMap<string, number>
  picked: Pick | null
  onPick(pick: Pick | null): void
}) {
  const all = createMemo<Pick[]>(() => [
    ...props.worktrees.map((w): Pick => ({ kind: 'existing', ...w })),
    ...props.branches.map((b): Pick => ({ kind: 'branch', ...b })),
  ])

  const pull = (pick: Pick) => props.pulls?.get(pick.branch)
  const meta = (pick: Pick) =>
    pick.kind === 'existing' ? pick.path : [pick.remote, relativeTime(pick.updatedAt)].filter(Boolean).join(' · ')

  return (
    <SearchPicker
      items={all()}
      fields={(pick) => [pick.branch, pick.kind === 'existing' ? pick.path : pick.remote ?? '', pull(pick) ? `#${pull(pick)}` : '']}
      row={(pick) => (
        <>
          <Icon name={pick.kind === 'existing' ? 'folder' : 'git-branch'} size={13} />
          <span class="pick-name">{pick.branch}</span>
          <Show when={pull(pick)}>{(number) => <span class="pick-pull">#{number()}</span>}</Show>
          <span class="pick-meta" data-path={pick.kind === 'existing' ? '' : undefined}>{meta(pick)}</span>
        </>
      )}
      picked={props.picked}
      onPick={props.onPick}
      placeholder="Search worktrees and branches"
      none="Every branch already has a worktree."
      noMatch={(query) => `No worktree or branch matches “${query}”.`}
    />
  )
}
