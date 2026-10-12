import { For, Show } from 'solid-js'
import { Button, Spinner } from '@gouda/ui/kit.tsx'
import { sameItem, type ProjectSource, type SourceConnection, type SourceItemKey } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import { createWorkspaceOf, FailureAlert, IssueRow, labelIn } from './IssuesSection.tsx'
import { createProjectSources, createSourceList } from './state.ts'
import type { SourceView } from './view.ts'
import './sources.css'

export type MyIssuesProps = {
  api: SourcesApi
  projectId: string
  /** A provider whose items are assigned to people. */
  view: SourceView
  selected: SourceItemKey | null
  onSelect(item: SourceItemKey): void
  onReconnect(): void
  onMapSources(): void
}

/** The sidebar's Issues segment: the active items assigned to whoever connected, in the project's mapped scopes. */
export function MyIssues(props: MyIssuesProps) {
  const { connections, mapping, providers } = createProjectSources(props.api, () => props.projectId)
  return (
    <div class="src-mine">
      <Show when={mapping() && connections()} fallback={<div class="src-loading"><Spinner /></div>}>
        <Show
          when={providers().has(props.view.provider)}
          fallback={
            <div class="src-mine-unmapped">
              <p class="src-empty">Choose which teams and projects this project shows issues from in its settings.</p>
              <Button onClick={() => props.onMapSources()}>Project settings</Button>
            </div>
          }
        >
          <MineList {...props} connections={connections()!} mapping={mapping()!} />
        </Show>
      </Show>
    </div>
  )
}

function MineList(props: MyIssuesProps & { connections: SourceConnection[]; mapping: ProjectSource[] }) {
  const source = createSourceList({
    api: props.api,
    projectId: () => props.projectId,
    provider: () => props.view.provider,
    query: () => '',
    mine: true,
    mapping: () => props.mapping,
  })
  const workspaceOf = createWorkspaceOf(() => props.connections, () => props.view, () => source.list()?.items ?? [])
  return (
    <Show
      when={source.list()}
      fallback={
        <Show when={source.failure()} fallback={<div class="src-loading"><Spinner /></div>}>
          {(failure) => (
            <div class="src-mine-unmapped">
              <p class="src-empty">{failure().text}</p>
              {failure().code === 'needs_auth'
                ? <Button onClick={() => props.onReconnect()}>Reconnect</Button>
                : <Button icon="refresh" onClick={() => void source.reload()}>Try again</Button>}
            </div>
          )}
        </Show>
      }
    >
      {(list) => (
        <>
          <For each={list().failures}>
            {(failure) => <FailureAlert failure={failure} label={labelIn(props.connections, failure.connectionId)} onReconnect={props.onReconnect} />}
          </For>
          <div class="src-rows" role="list" aria-label="Assigned to you">
            <For each={list().items}>
              {(item) => (
                <IssueRow item={item} view={props.view} workspace={workspaceOf(item.connectionId)} selected={sameItem(props.selected, item)} onSelect={props.onSelect} />
              )}
            </For>
          </div>
          <Show when={!list().items.length}>
            <p class="src-empty">Nothing open is assigned to you in {props.view.label}.</p>
          </Show>
        </>
      )}
    </Show>
  )
}
