import { createEffect, createMemo, createSignal, For, on, Show, type JSX } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { Alert, Button, EmptyState, IconButton, PanelResize, SegmentedControl, Spinner, TextInput } from '@gouda/ui/kit.tsx'
import { createSavedViews, SavedViewDialog, SavedViewPicker } from '@gouda/ui/saved-views.tsx'
import { sameItem, type IssueView, type ProjectSource, type SourceConnection, type SourceFailure, type SourceItem, type SourceItemKey } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import { ItemDetail } from './ItemDetail.tsx'
import { StartWorktreeDialog } from './StartWorktreeDialog.tsx'
import { createProjectSources, createSourceList } from './state.ts'
import type { SourceView } from './view.ts'
import './sources.css'

export type IssuesSectionProps = {
  api: SourcesApi
  projectId: string
  /** The providers Gouda can show, in switch order. */
  views: SourceView[]
  /** The item open beside the list. */
  selected: SourceItemKey | null
  onSelect(item: SourceItemKey): void
  /** Opens Settings, where a turned-down key is replaced. */
  onReconnect(): void
  /** Opens the project's settings, where its sources are mapped. */
  onMapSources(): void
  onOpen(url: string): void
  /** The worktree selected in the project, which an item can be linked to. */
  worktree: { id: string; name: string } | null
  /** A worktree just started from an item, with the prompt Claude should start on when that was asked for. */
  onStarted(worktree: Worktree, prompt: string | null): void
  onGoToWorktree(worktreeId: string): void
  onFail(error: unknown): void
  /** An item in the list was right-clicked. */
  onItemContextMenu?(item: SourceItemKey, event: MouseEvent): void
}

/** The Issues section: a switch between the providers the project maps, the chosen one's items, and the one picked from them. */
export function IssuesSection(props: IssuesSectionProps) {
  const { connections, mapping, providers } = createProjectSources(props.api, () => props.projectId)
  const mapped = createMemo(() => props.views.filter((view) => providers().has(view.provider)))
  // A fresh key for each item picked, since a store keeps one object for the pick and changes it in place.
  const selected = createMemo<SourceItemKey | null>(
    () => (props.selected ? { provider: props.selected.provider, connectionId: props.selected.connectionId, identifier: props.selected.identifier } : null),
    null,
    { equals: (a, b) => a === b || (!!a && !!b && sameItem(a, b)) },
  )
  const [chosen, setChosen] = createSignal<string | null>(selected()?.provider ?? null)
  createEffect(on(() => selected()?.provider, (provider) => provider && setChosen(provider), { defer: true }))
  const view = createMemo(() => mapped().find((v) => v.provider === chosen()) ?? mapped()[0])
  createEffect(() => {
    if (view() && view()!.provider !== chosen()) setChosen(view()!.provider)
  })
  const [starting, setStarting] = createSignal<SourceItemKey | null>(null)
  // An item opened from elsewhere, such as a pull request's linked issues, shows even when the project doesn't map it.
  const unmapped = createMemo(() => {
    const key = selected()
    const shown = key && props.views.find((v) => v.provider === key.provider)
    return key && shown && !mapped().includes(shown) ? { key, view: shown } : null
  })
  const mapsItem = (key: SourceItemKey) => (mapping() ?? []).some((source) => source.connectionId === key.connectionId)
  const detail = (key: SourceItemKey, shown: SourceView) => (
    <ItemDetail
      api={props.api}
      view={shown}
      itemKey={key}
      onOpen={props.onOpen}
      onReconnect={props.onReconnect}
      onOpenItem={(identifier) => props.onSelect({ ...key, identifier })}
      worktree={props.worktree}
      onStart={mapsItem(key) ? () => setStarting(key) : undefined}
      onFail={props.onFail}
    />
  )

  return (
    <div class="src-issues">
      <Show when={mapping() && connections()} fallback={<div class="src-loading"><Spinner /></div>}>
        <Show
          when={view()}
          keyed
          fallback={
            <Show
              when={unmapped()}
              keyed
              fallback={
                <EmptyState
                  icon="circle-dot"
                  title="No issues linked yet"
                  body="Choose which teams and projects this project shows issues from in its settings."
                  action={<Button onClick={() => props.onMapSources()}>Project settings</Button>}
                />
              }
            >
              {(opened) => <div class="src-detail">{detail(opened.key, opened.view)}</div>}
            </Show>
          }
        >
          {(shown) => (
            <>
              <IssueList
                {...props}
                view={shown}
                connections={connections()!}
                mapping={mapping()!}
                onStart={setStarting}
                switcher={
                  <Show when={mapped().length > 1}>
                    <SegmentedControl options={mapped().map((v) => ({ value: v.provider, label: v.label }))} value={shown.provider} onChange={setChosen} />
                  </Show>
                }
              />
              <PanelResize id="issues-list" label="Resize the issue list" min={260} />
              <div class="src-detail">
                <Show
                  when={selected()?.provider === shown.provider ? selected() : null}
                  keyed
                  fallback={<EmptyState icon="circle-dot" title="Choose an issue" body="Pick an issue to read it here." />}
                >
                  {(key) => detail(key, shown)}
                </Show>
              </div>
              <Show when={starting()} keyed>
                {(key) => (
                  <StartWorktreeDialog
                    api={props.api}
                    projectId={props.projectId}
                    itemKey={key}
                    view={shown}
                    onStarted={props.onStarted}
                    onGoToWorktree={props.onGoToWorktree}
                    onClose={() => setStarting(null)}
                  />
                )}
              </Show>
            </>
          )}
        </Show>
      </Show>
    </div>
  )
}

function IssueList(
  props: IssuesSectionProps & { view: SourceView; connections: SourceConnection[]; mapping: ProjectSource[]; switcher: JSX.Element; onStart(item: SourceItemKey): void },
) {
  const [search, setSearch] = createSignal('')
  const views = createSavedViews<IssueView>({
    api: props.api,
    path: '/v1/sources/views',
    channel: 'sources:views',
    storageKey: 'gouda.issues.views',
    place: () => `${props.projectId}\n${props.view.provider}`,
    offers: (view) => view.provider === props.view.provider,
  })
  const [editing, setEditing] = createSignal<{ view: IssueView | null } | null>(null)
  // A saved view's terms go before what's typed, and the list waits for the views when the provider has them.
  const query = () => {
    if (!props.view.terms) return search()
    const terms = views.query()
    return terms == null ? null : [terms, search()].filter(Boolean).join(' ')
  }
  const source = createSourceList({
    api: props.api,
    projectId: () => props.projectId,
    provider: () => props.view.provider,
    query,
    mapping: () => props.mapping,
  })
  const labelOf = (connectionId: string) => labelIn(props.connections, connectionId)
  const workspaceOf = createWorkspaceOf(() => props.connections, () => props.view, () => source.list()?.items ?? [])

  return (
    <section class="src-list" aria-label={`${props.view.label} issues`}>
      <div class="src-list-bar">
        <div class="src-row">
          {props.switcher}
          <span class="src-grow" />
          <IconButton icon="refresh" title="Refresh" size={13} disabled={source.loading()} onClick={() => void source.reload()} />
        </div>
        <Show when={props.view.terms}>
          <SavedViewPicker views={views} everything="All open" onEdit={(view) => setEditing({ view })} onNew={() => setEditing({ view: null })} />
        </Show>
        <TextInput type="search" placeholder={props.view.searchPlaceholder} aria-label={props.view.searchPlaceholder} value={search()} onInput={(e) => setSearch(e.currentTarget.value)} />
      </div>
      <Show
        when={source.list()}
        fallback={
          <Show when={source.failure()} fallback={<div class="src-loading"><Spinner /></div>}>
            {(failure) => (
              <EmptyState
                icon="alert"
                title="Couldn't load issues."
                body={failure().text}
                action={failure().code === 'needs_auth'
                  ? <Button onClick={() => props.onReconnect()}>Reconnect</Button>
                  : <Button icon="refresh" onClick={() => void source.reload()}>Try again</Button>}
              />
            )}
          </Show>
        }
      >
        {(list) => (
          <div class="src-list-scroll">
            <For each={list().failures}>
              {(failure) => <FailureAlert failure={failure} label={labelOf(failure.connectionId)} onReconnect={props.onReconnect} />}
            </For>
            <div class="src-rows" role="list" aria-label={`${props.view.label} issues`}>
              <For each={list().items}>
                {(item) => (
                  <IssueRow
                    item={item}
                    view={props.view}
                    workspace={workspaceOf(item.connectionId)}
                    selected={sameItem(props.selected, item)}
                    onSelect={props.onSelect}
                    onOpen={props.onOpen}
                    onStart={props.onStart}
                    onContextMenu={props.onItemContextMenu}
                  />
                )}
              </For>
            </div>
            <Show when={!list().items.length}>
              <p class="src-empty">
                {search().trim() ? `No issues match “${search().trim()}”.` : views.current() ? `No issues in ${views.current()!.name}.` : props.view.empty}
              </p>
            </Show>
          </div>
        )}
      </Show>
      <Show when={editing()} keyed>
        {(open) => (
          <Show when={props.view.terms}>
            {(terms) => (
              <SavedViewDialog
                view={open.view}
                views={views}
                fresh={{ provider: props.view.provider }}
                hint={terms().hint}
                namePlaceholder={terms().nameExample}
                queryPlaceholder={terms().example}
                onClose={() => setEditing(null)}
              />
            )}
          </Show>
        )}
      </Show>
    </section>
  )
}

export const labelIn = (connections: SourceConnection[], connectionId: string) => connections.find((c) => c.id === connectionId)?.label ?? 'A workspace'

/** Names an item's workspace, but only while the list mixes several. */
export function createWorkspaceOf(connections: () => SourceConnection[], view: () => SourceView, items: () => SourceItem[]) {
  const several = createMemo(() => new Set(items().map((item) => item.connectionId)).size > 1)
  return (connectionId: string): string | null => (several() ? labelIn(connections(), connectionId).replace(`${view().label} · `, '') : null)
}

/** A workspace that couldn't list its items, above the others'. */
export function FailureAlert(props: { failure: SourceFailure; label: string; onReconnect(): void }) {
  const turnedDown = () => props.failure.error === 'needs_auth'
  return (
    <Alert
      tone="warn"
      title={turnedDown() ? `${props.label} needs a new key.` : `Couldn't load ${props.label}.`}
      actions={turnedDown() ? <Button variant="quiet" onClick={() => props.onReconnect()}>Reconnect</Button> : undefined}
    >
      {props.failure.message}
    </Alert>
  )
}

/** One item in a list. Picking it selects it; with `onStart` it offers to start a worktree for it, and with `onOpen` to open it at its source. */
export function IssueRow(props: {
  item: SourceItem
  view: SourceView
  workspace: string | null
  selected: boolean
  onSelect(item: SourceItemKey): void
  onOpen?(url: string): void
  onStart?(item: SourceItemKey): void
  onContextMenu?(item: SourceItemKey, event: MouseEvent): void
}) {
  const ref = (): SourceItemKey => ({ provider: props.item.provider, connectionId: props.item.connectionId, identifier: props.item.identifier })
  return (
    <div class="src-item" role="listitem" data-selected={props.selected ? '' : undefined} onContextMenu={(event) => props.onContextMenu?.(ref(), event)}>
      <button type="button" class="src-item-main" onClick={() => props.onSelect(ref())}>
        <props.view.Row item={props.item} workspace={props.workspace} />
      </button>
      <Show when={props.onStart}>
        {(start) => <IconButton icon="folder-plus" title="Start a worktree" size={13} onClick={() => start()(ref())} />}
      </Show>
      <Show when={props.onOpen}>
        {(open) => <IconButton icon="external-link" title={`Open in ${props.view.label}`} size={13} onClick={() => open()(props.item.url)} />}
      </Show>
    </div>
  )
}
