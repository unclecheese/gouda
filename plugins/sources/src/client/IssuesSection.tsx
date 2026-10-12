import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js'
import { Alert, Button, EmptyState, IconButton, SegmentedControl, Spinner, TextInput } from '@gouda/ui/kit.tsx'
import type { ProjectSource, ProjectSourcesChanged, SourceConnection, SourceItem, SourceItemKey } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import { ItemDetail } from './ItemDetail.tsx'
import { createSourceList } from './state.ts'
import type { SourceView } from './view.ts'
import './sources.css'

export type IssuesSectionProps = {
  api: SourcesApi
  projectId: string
  /** The providers Gouda can show, in switch order. */
  views: SourceView[]
  /** The item open beside the list. */
  selected: SourceItemKey | null
  onSelect(key: SourceItemKey): void
  /** Opens Settings, where a turned-down key is replaced. */
  onReconnect(): void
  /** Opens the project's settings, where its sources are mapped. */
  onMapSources(): void
  onOpen(url: string): void
}

/** The Issues section: a switch between the providers the project maps, the chosen one's items, and the one picked from them. */
export function IssuesSection(props: IssuesSectionProps) {
  const [connections, { mutate: setConnections }] = createResource(() => props.api.get<SourceConnection[]>('/v1/sources/connections'))
  const [mapping, { mutate: setMapping }] = createResource(() => props.projectId, (id) => props.api.get<ProjectSource[]>(`/v1/projects/${encodeURIComponent(id)}/sources`))
  onCleanup(props.api.on('sources:connections', (next: SourceConnection[]) => setConnections(next)))
  onCleanup(props.api.on('sources:projects', (changed: ProjectSourcesChanged) => {
    if (changed.projectId === props.projectId) setMapping(changed.sources)
  }))

  const mapped = createMemo(() => {
    const providers = new Set((mapping() ?? []).map((row) => connections()?.find((c) => c.id === row.connectionId)?.provider))
    return props.views.filter((view) => providers.has(view.provider))
  })
  const [chosen, setChosen] = createSignal<string | null>(null)
  const view = createMemo(() => mapped().find((v) => v.provider === chosen()) ?? mapped()[0])
  createEffect(() => {
    if (view() && view()!.provider !== chosen()) setChosen(view()!.provider)
  })
  // An item opened from elsewhere, such as the sidebar, brings its provider's list with it.
  createEffect(on(() => props.selected?.provider, (provider) => {
    if (provider && mapped().some((v) => v.provider === provider)) setChosen(provider)
  }))

  return (
    <div class="src-issues">
      <Show when={mapping() && connections()} fallback={<div class="src-loading"><Spinner /></div>}>
        <Show
          when={view()}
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
          {(shown) => (
            <>
              <IssueList
                {...props}
                view={shown}
                connections={connections()!}
                mapping={mapping()!}
                switcher={
                  <Show when={mapped().length > 1}>
                    <SegmentedControl options={mapped().map((v) => ({ value: v.provider, label: v.label }))} value={shown.provider} onChange={setChosen} />
                  </Show>
                }
              />
              <div class="src-detail">
                <Show
                  when={props.selected?.provider === shown.provider ? props.selected : null}
                  keyed
                  fallback={<EmptyState icon="circle-dot" title="Choose an issue" body="Pick an issue to read it here." />}
                >
                  {(key) => (
                    <ItemDetail
                      api={props.api}
                      view={shown}
                      itemKey={key}
                      onOpen={props.onOpen}
                      onReconnect={props.onReconnect}
                      onOpenItem={(identifier) => props.onSelect({ ...key, identifier })}
                    />
                  )}
                </Show>
              </div>
            </>
          )}
        </Show>
      </Show>
    </div>
  )
}

function IssueList(props: IssuesSectionProps & { view: SourceView; connections: SourceConnection[]; mapping: ProjectSource[]; switcher: JSX.Element }) {
  const [search, setSearch] = createSignal('')
  const source = createSourceList({
    api: props.api,
    projectId: () => props.projectId,
    provider: () => props.view.provider,
    query: search,
    mapping: () => props.mapping,
  })
  const labelOf = (connectionId: string) => props.connections.find((c) => c.id === connectionId)?.label ?? 'A workspace'
  const workspaceOf = (connectionId: string) => labelOf(connectionId).replace(`${props.view.label} · `, '')
  const isSelected = (item: SourceItem) =>
    props.selected?.provider === item.provider && props.selected.connectionId === item.connectionId && props.selected.identifier === item.identifier
  const several = createMemo(() => new Set((source.list()?.items ?? []).map((item) => item.connectionId)).size > 1)

  return (
    <section class="src-list" aria-label={`${props.view.label} issues`}>
      <div class="src-list-bar">
        <div class="src-row">
          {props.switcher}
          <span class="src-grow" />
          <IconButton icon="refresh" title="Refresh" size={13} disabled={source.loading()} onClick={() => void source.reload()} />
        </div>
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
              {(failure) => (
                <Alert
                  tone="warn"
                  title={failure.error === 'needs_auth' ? `${labelOf(failure.connectionId)} needs a new key.` : `Couldn't load ${labelOf(failure.connectionId)}.`}
                  actions={failure.error === 'needs_auth' ? <Button variant="quiet" onClick={() => props.onReconnect()}>Reconnect</Button> : undefined}
                >
                  {failure.message}
                </Alert>
              )}
            </For>
            <div class="src-rows" role="list" aria-label={`${props.view.label} issues`}>
              <For each={list().items}>
                {(item) => (
                  <IssueRow
                    item={item}
                    view={props.view}
                    workspace={several() ? workspaceOf(item.connectionId) : null}
                    selected={isSelected(item)}
                    onSelect={() => props.onSelect({ provider: item.provider, connectionId: item.connectionId, identifier: item.identifier })}
                    onOpen={props.onOpen}
                  />
                )}
              </For>
            </div>
            <Show when={!list().items.length}>
              <p class="src-empty">{search().trim() ? `No issues match “${search().trim()}”.` : props.view.empty}</p>
            </Show>
          </div>
        )}
      </Show>
    </section>
  )
}

function IssueRow(props: { item: SourceItem; view: SourceView; workspace: string | null; selected: boolean; onSelect(): void; onOpen(url: string): void }) {
  return (
    <div class="src-item" role="listitem" data-selected={props.selected ? '' : undefined}>
      <button type="button" class="src-item-main" aria-current={props.selected ? 'true' : undefined} onClick={() => props.onSelect()}>
        <props.view.Row item={props.item} workspace={props.workspace} />
      </button>
      <IconButton icon="external-link" title={`Open in ${props.view.label}`} size={13} onClick={() => props.onOpen(props.item.url)} />
    </div>
  )
}
