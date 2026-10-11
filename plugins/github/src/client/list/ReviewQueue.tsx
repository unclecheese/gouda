import { For, Show } from 'solid-js'
import { Spinner } from '@gouda/ui/kit.tsx'
import type { GitHubApi } from '../api.ts'
import { PullRow } from './PullRow.tsx'
import { createPullList } from './state.ts'
import './list.css'

/** The sidebar's Reviews segment: the project's open pull requests waiting on the user's review, or a team of theirs. */
export function ReviewQueue(props: {
  api: GitHubApi
  projectId: string
  /** `owner/name`. */
  repo: string
  selected: number | null
  onSelect(number: number): void
  onGoToWorktree(worktreeId: string): void
}) {
  const list = createPullList({ api: props.api, projectId: () => props.projectId, repo: () => props.repo, state: () => 'open', filter: () => 'review' })
  return (
    <div class="gh-queue">
      <Show
        when={list.pulls()}
        fallback={
          <Show when={list.failure()} fallback={<div class="gh-list-loading"><Spinner /></div>}>
            {(failure) => <p class="gh-list-empty">{failure().text}</p>}
          </Show>
        }
      >
        <div class="gh-list-rows" role="list" aria-label="Waiting on your review">
          <For each={list.pulls()}>
            {(pull) => (
              <PullRow
                pull={pull}
                compact
                selected={props.selected === pull.number}
                onSelect={() => props.onSelect(pull.number)}
                onGoToWorktree={props.onGoToWorktree}
              />
            )}
          </For>
        </div>
        <Show when={!list.pulls()!.length}>
          <p class="gh-list-empty">Nothing is waiting on your review.</p>
        </Show>
      </Show>
    </div>
  )
}
