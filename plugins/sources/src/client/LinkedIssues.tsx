import { createMemo, createResource, For, onCleanup, Show } from 'solid-js'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import { Alert, Button, Fold, IconButton } from '@gouda/ui/kit.tsx'
import { sameItem, type SourceConnection, type SourceItem, type SourceItemKey, type SourceItemList, type SourceLink, type SourceLinksChanged } from '../contract.ts'
import type { SourcesApi } from './api.ts'
import { FOCUS_THROTTLE_MS } from './state.ts'
import { createWorkspaceOf, FailureAlert, IssueRow, labelIn } from './IssuesSection.tsx'
import type { SourceRef, SourceView } from './view.ts'
import './sources.css'

export type LinkedIssuesProps = {
  api: SourcesApi
  views: SourceView[]
  /** The worktree the pull request is checked out in, whose links are listed beside the ones `text` names. */
  worktreeId: string | null
  /** Where to find links to issues, such as the pull request's description. */
  text: string | null
  onSelect(item: SourceItemKey): void
  onOpen(url: string): void
  /** Opens Settings, where a source is connected or a turned-down key replaced. */
  onConnect(): void
}

/** An issue the pull request points at: a worktree link knows its connection, a URL in the text doesn't yet. */
type Entry = { identifier: string; url: string; title: string | null; key: SourceItemKey | null }

/** Whether `url` is the item `ref` points at, or a page under it. */
const pointsAt = (url: string, ref: SourceRef) => {
  const at = url.toLowerCase()
  const want = ref.url.toLowerCase()
  return at === want || at.startsWith(`${want}/`)
}

/**
 * The Linked issues fold: the worktree's links and the issues `text` links to, each with its title and state
 * once looked up, opening in the Issues section. Left out when there are none.
 */
export function LinkedIssues(props: LinkedIssuesProps) {
  const [connections, { mutate: setConnections }] = createResource(() => props.api.get<SourceConnection[]>('/v1/sources/connections').catch(() => []))
  const [links, { mutate: setLinks }] = createResource(
    () => props.worktreeId,
    (id) => props.api.get<SourceLink[]>(`/v1/worktrees/${encodeURIComponent(id)}/links`).catch((): SourceLink[] => []),
  )
  onCleanup(props.api.on('sources:connections', (next: SourceConnection[]) => setConnections(next)))
  onCleanup(props.api.on('sources:links', (changed: SourceLinksChanged) => {
    if (changed.worktreeId === props.worktreeId) setLinks(changed.links)
  }))

  const entries = createMemo(() => new Map(props.views.map((view) => {
    const linked = (props.worktreeId ? links() ?? [] : []).filter((link) => link.provider === view.provider)
    const refs = (props.text && view.refsIn?.(props.text)) || []
    return [view.provider, [
      ...linked.map((link): Entry => ({ identifier: link.identifier, url: link.url, title: link.title, key: link })),
      ...refs.filter((ref) => !linked.some((link) => pointsAt(link.url, ref))).map((ref): Entry => ({ ...ref, title: null, key: null })),
    ]]
  })))
  const entriesOf = (view: SourceView) => entries().get(view.provider) ?? []
  const count = () => [...entries().values()].reduce((sum, list) => sum + list.length, 0)
  // Looking up waits for the links, so they're looked up with the description's issues in one go.
  const ready = () => !connections.loading && !(props.worktreeId && links.loading)

  return (
    <Show when={ready() && count()}>
      <Fold title="Linked issues" count={count()}>
        <div class="src-linked">
          <For each={props.views}>
            {(view) => (
              <Show when={entriesOf(view).length}>
                <LinkedGroup {...props} view={view} entries={entriesOf(view)} connections={connections() ?? []} />
              </Show>
            )}
          </For>
        </div>
      </Fold>
    </Show>
  )
}

/** One provider's linked issues, looked up together in every workspace connected to it. */
function LinkedGroup(props: LinkedIssuesProps & { view: SourceView; entries: Entry[]; connections: SourceConnection[] }) {
  const connected = () => props.connections.some((c) => c.provider === props.view.provider)
  const identifiers = createMemo(() => [...new Set(props.entries.map((e) => e.identifier))].sort().join('\n'))
  // A connection added, replaced or reconnected may find what the last lookup couldn't.
  let lookedAt = 0
  const [found, { refetch }] = createResource(
    () => (connected() ? { identifiers: identifiers(), connections: props.connections } : false),
    ({ identifiers }) => {
      lookedAt = Date.now()
      return props.api.post<SourceItemList | null>(`/v1/sources/${encodeURIComponent(props.view.provider)}/lookup`, { identifiers: identifiers.split('\n') })
    },
  )
  const onFocus = () => {
    if (lookedAt && Date.now() - lookedAt >= FOCUS_THROTTLE_MS) void refetch()
  }
  window.addEventListener('focus', onFocus)
  onCleanup(() => window.removeEventListener('focus', onFocus))
  const list = (): SourceItemList => (found.error ? null : found()) ?? { items: [], failures: [] }
  const failure = () => {
    const error: unknown = found.error
    return error ? { code: error instanceof ApiError ? error.code : 'unknown', text: messageOf(error) } : null
  }
  const workspaceOf = createWorkspaceOf(() => props.connections, () => props.view, () => list().items)
  const itemFor = (entry: Entry): SourceItem | undefined =>
    list().items.find((item) => (entry.key ? sameItem(entry.key, item) : pointsAt(item.url, entry)))

  return (
    <>
      <Show when={!connected()}>
        <Alert tone="warn" actions={<Button variant="quiet" onClick={() => props.onConnect()}>Connect {props.view.label}</Button>}>
          {`Connect ${props.view.label} to see these issues' titles.`}
        </Alert>
      </Show>
      <Show when={failure()}>
        {(f) => (
          <Alert
            tone="warn"
            title={`Couldn't look up these ${props.view.label} issues.`}
            actions={f().code === 'needs_auth' ? <Button variant="quiet" onClick={() => props.onConnect()}>Reconnect</Button> : undefined}
          >
            {f().text}
          </Alert>
        )}
      </Show>
      <For each={list().failures}>
        {(f) => <FailureAlert failure={f} label={labelIn(props.connections, f.connectionId)} onReconnect={props.onConnect} />}
      </For>
      <div class="src-rows" role="list" aria-label={`Linked ${props.view.label} issues`}>
        <For each={props.entries}>
          {(entry) => (
            <Show
              when={itemFor(entry)}
              keyed
              fallback={<UnresolvedRow entry={entry} view={props.view} onSelect={props.onSelect} onOpen={props.onOpen} />}
            >
              {(item) => (
                <IssueRow item={item} view={props.view} workspace={workspaceOf(item.connectionId)} selected={false} onSelect={props.onSelect} onOpen={props.onOpen} />
              )}
            </Show>
          )}
        </For>
      </div>
    </>
  )
}

/** An issue not looked up: its identifier, and its title when a link kept one. Without a connection to open it in, it opens at its source. */
function UnresolvedRow(props: { entry: Entry; view: SourceView; onSelect(item: SourceItemKey): void; onOpen(url: string): void }) {
  const open = () => (props.entry.key ? props.onSelect(props.entry.key) : props.onOpen(props.entry.url))
  return (
    <div class="src-item" role="listitem">
      <button type="button" class="src-item-main" onClick={open}>
        <span class="src-linked-row">
          <span class="src-linked-identifier">{props.entry.identifier}</span>
          <Show when={props.entry.title}>{(title) => <span class="src-linked-title">{title()}</span>}</Show>
        </span>
      </button>
      <IconButton icon="external-link" title={`Open in ${props.view.label}`} size={13} onClick={() => props.onOpen(props.entry.url)} />
    </div>
  )
}
