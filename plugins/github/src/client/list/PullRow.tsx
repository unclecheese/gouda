import { Show, type JSX } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Badge, IconButton, StatusDot } from '@gouda/ui/kit.tsx'
import type { ListedPull } from '../../contract.ts'
import { checksDot, reviewBadge } from './model.ts'

/**
 * One pull request in a list: its title, then who opened it and where it stands, then who it's assigned to. Picking the
 * row opens it; `actions` sit at its end, beside Open on GitHub and Go to worktree when it has one.
 */
export function PullRow(props: {
  pull: ListedPull
  selected?: boolean
  /** Just the title and who and when, for the sidebar. */
  compact?: boolean
  onSelect(): void
  onGoToWorktree(worktreeId: string): void
  /** Opens the pull request's page on GitHub. */
  onOpen?(url: string): void
  onContextMenu?(event: MouseEvent): void
  actions?: JSX.Element
}) {
  const dot = () => checksDot(props.pull.checks)
  const review = () => reviewBadge(props.pull.reviewDecision)
  return (
    <div
      class="gh-pull"
      role="listitem"
      data-selected={props.selected ? '' : undefined}
      data-compact={props.compact ? '' : undefined}
      onContextMenu={(event) => props.onContextMenu?.(event)}
    >
      <button type="button" class="gh-pull-main" onClick={() => props.onSelect()}>
        <span class="gh-pull-line">
          <Show when={dot()}>{(d) => <StatusDot tone={d().tone} title={d().title} />}</Show>
          <span class="gh-pull-title">{props.pull.title}</span>
          <Show when={props.pull.draft}><Badge tone="muted">Draft</Badge></Show>
        </span>
        <span class="gh-pull-meta">
          <span class="gh-pull-number">#{props.pull.number}</span>
          <span>{props.pull.author ?? 'ghost'}</span>
          <span>{relativeAge(props.pull.updatedAt)}</span>
          <Show when={!props.compact}>
            <span class="gh-pull-branch" title={`${props.pull.headRef} into ${props.pull.baseRef}`}>{props.pull.headRef}</span>
            <Show when={props.pull.stackedOn}>{(under) => <span class="gh-pull-stacked">Stacked on #{under()}</span>}</Show>
            <Show when={review()}>{(r) => <Badge tone={r().tone}>{r().label}</Badge>}</Show>
          </Show>
        </span>
        <Show when={!props.compact}>
          <span class="gh-pull-assignees" data-none={props.pull.assignees.length ? undefined : ''}>
            {props.pull.assignees.length ? `Assigned to ${props.pull.assignees.join(', ')}` : 'Unassigned'}
          </span>
        </Show>
      </button>
      <span class="gh-pull-actions">
        {props.actions}
        <Show when={props.onOpen}>
          {(open) => <IconButton icon="external-link" title="Open on GitHub" size={13} onClick={() => open()(props.pull.url)} />}
        </Show>
        <Show when={props.pull.worktreeId}>
          {(id) => <IconButton icon="git-branch" title="Go to worktree" size={13} onClick={() => props.onGoToWorktree(id())} />}
        </Show>
      </span>
    </div>
  )
}
