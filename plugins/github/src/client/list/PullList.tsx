import { createEffect, createMemo, createSignal, For, Show, type JSX } from 'solid-js'
import { relativeAge } from '@gouda/ui/age.ts'
import { Alert, Button, EmptyState, Spinner, Tabs, TextInput } from '@gouda/ui/kit.tsx'
import { SavedViewDialog, SavedViewPicker } from '@gouda/ui/saved-views.tsx'
import type { ListedPull, PullView } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'
import { actionFailure } from '../pr/model.ts'
import { createListFilters } from './filters.ts'
import { matchesSearch, STATES } from './model.ts'
import { PullRow } from './PullRow.tsx'
import { createPullList } from './state.ts'
import { createPullViews } from './views.ts'
import './list.css'

export type PullListProps = {
  api: GitHubApi
  projectId: string
  /** `owner/name`. */
  repo: string
  selected: number | null
  onSelect(number: number): void
  onGoToWorktree(worktreeId: string): void
  /** Opens a pull request's page on GitHub. */
  onOpen?(url: string): void
  onReconnect(): void
  /** More actions at the end of a row. */
  rowActions?(pull: ListedPull): JSX.Element
  /** A row was right-clicked. */
  onRowContextMenu?(pull: ListedPull, event: MouseEvent): void
}

/** How many pull requests a search reads on through the list's pages for, before it waits for Load more. */
const SEARCH_REACH = 300

/**
 * The project's pull requests: Open, Closed and Merged tabs, the saved views, a search box, and Load more for older
 * pages. A search reads on through the pages, up to `SEARCH_REACH` pull requests, so it covers more than the first.
 */
export function PullList(props: PullListProps) {
  const { state, setState, search, setSearch } = createListFilters(() => props.projectId)
  const views = createPullViews(props.api, () => props.projectId)
  const [editing, setEditing] = createSignal<{ view: PullView | null } | null>(null)
  const list = createPullList({ api: props.api, projectId: () => props.projectId, repo: () => props.repo, state, query: views.query })
  const shown = createMemo(() => (list.pulls() ?? []).filter((pull) => matchesSearch(pull, search())))
  const reaching = () => !!search().trim() && list.more() && !list.failure() && (list.pulls()?.length ?? 0) < SEARCH_REACH
  createEffect(() => {
    if (reaching() && !list.loading()) void list.loadMore()
  })

  return (
    <section class="gh-list" aria-label="Pull request list">
      <div class="gh-list-bar">
        <Tabs label="Pull request state" tabs={STATES} active={state()} onChange={setState} />
        <SavedViewPicker views={views} everything="All" onEdit={(view) => setEditing({ view })} onNew={() => setEditing({ view: null })} />
        <TextInput type="search" placeholder="Search by number, title, author or branch" aria-label="Search pull requests" value={search()} onInput={(e) => setSearch(e.currentTarget.value)} />
      </div>
      <Show
        when={list.pulls()}
        fallback={
          <Show when={list.failure()} fallback={<div class="gh-list-loading"><Spinner /></div>}>
            {(failure) => (
              <EmptyState
                icon="alert"
                title="Couldn't load pull requests."
                body={failure().text}
                action={failure().code === 'reauth'
                  ? <Button onClick={() => props.onReconnect()}>Reconnect GitHub</Button>
                  : <Button icon="refresh" onClick={() => void list.reload()}>Try again</Button>}
              />
            )}
          </Show>
        }
      >
        <div class="gh-list-scroll">
          <Show when={list.stale()}>
            {(stale) => (
              <div class="gh-list-stale">
                <Alert tone="warn" title={`Couldn't refresh from GitHub. Last refreshed ${relativeAge(stale().fetchedAt)}.`} actions={<Button variant="quiet" icon="refresh" disabled={list.loading()} onClick={() => void list.reload()}>Try again</Button>}>
                  {actionFailure({ message: stale().error, code: stale().code }).text}
                </Alert>
              </div>
            )}
          </Show>
          <div class="gh-list-rows" role="list" aria-label="Pull requests">
            <For each={shown()}>
              {(pull) => (
                <PullRow
                  pull={pull}
                  selected={props.selected === pull.number}
                  onSelect={() => props.onSelect(pull.number)}
                  onGoToWorktree={props.onGoToWorktree}
                  onOpen={props.onOpen}
                  actions={props.rowActions?.(pull)}
                  onContextMenu={(event) => props.onRowContextMenu?.(pull, event)}
                />
              )}
            </For>
          </div>
          <Show when={!shown().length}>
            <p class="gh-list-empty">
              {reaching()
                ? 'Searching older pull requests…'
                : search().trim()
                ? `No pull requests match “${search().trim()}”.`
                : views.current() ? `No ${state()} pull requests in ${views.current()!.name}.` : `No ${state()} pull requests here.`}
            </p>
          </Show>
          <Show when={list.more() && !reaching()}>
            <Button class="gh-list-more" disabled={list.loading()} onClick={() => void list.loadMore()}>Load more</Button>
          </Show>
        </div>
      </Show>
      <Show when={editing()}>
        {(open) => (
          <SavedViewDialog
            view={open().view}
            views={views}
            hint={<>GitHub search terms, such as <code>no:assignee draft:false review:none</code> or <code>label:"Product PR"</code>. Leave it empty for every pull request.</>}
            namePlaceholder="Needs a review"
            queryPlaceholder="draft:false review:none"
            onClose={() => setEditing(null)}
          />
        )}
      </Show>
    </section>
  )
}
