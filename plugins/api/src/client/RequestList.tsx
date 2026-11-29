import { createSignal, For, Show } from 'solid-js'
import { ConfirmButton, ContextMenu, Icon, IconButton, SegmentedControl, type ContextMenuItem } from '@gouda/ui/kit.tsx'
import type { ApiRequest } from '../contract.ts'
import type { ApiPanel, Entry, View } from './panel.ts'

export function MethodTag(props: { method: string }) {
  return <span class="api-method" data-method={props.method}>{props.method === 'DELETE' ? 'DEL' : props.method === 'OPTIONS' ? 'OPT' : props.method}</span>
}

const matches = (filter: string, ...texts: string[]) => {
  const needle = filter.trim().toLowerCase()
  return !needle || texts.some((t) => t.toLowerCase().includes(needle))
}

/**
 * The requests the worktree can open: the ones not saved yet, the worktree's own, and the project's
 * under their folders, with a switch over to the project's variables.
 */
export function RequestList(props: { panel: ApiPanel }) {
  const panel = () => props.panel
  const [filter, setFilter] = createSignal('')
  const [menu, setMenu] = createSignal<{ x: number; y: number; row: ApiRequest } | null>(null)
  const shown = (row: ApiRequest) => matches(filter(), row.name, row.url, row.folder, row.method)
  const own = () => panel().lists().worktree.filter(shown)
  const groups = () => panel().groups().map((g) => ({ ...g, requests: g.requests.filter(shown) })).filter((g) => g.requests.length)
  const drafts = () => panel().drafts().filter((e) => matches(filter(), e.draft().name, e.draft().url))
  const nothing = () => panel().loaded() && !panel().lists().worktree.length && !panel().lists().project.length

  const row = (request: ApiRequest, nested: boolean) => {
    const entry = () => panel().entryFor(request.id)
    const selected = () => panel().view() === 'requests' && panel().active().id() === request.id
    return (
      <div class="api-row" data-selected={selected() ? '' : undefined} data-nested={nested ? '' : undefined}>
        <button
          type="button"
          class="api-row-main"
          title={request.url}
          aria-current={selected() ? 'true' : undefined}
          onClick={() => panel().open(request)}
          onContextMenu={(e) => {
            e.preventDefault()
            setMenu({ x: e.clientX, y: e.clientY, row: request })
          }}
        >
          <MethodTag method={entry()?.draft().method ?? request.method} />
          <span class="api-row-name">{request.name}</span>
          <Show when={entry()?.dirty()}><span class="api-dirty" title="Unsaved changes" /></Show>
        </button>
        <span class="api-row-actions">
          <IconButton icon="copy" size={12} title={`Duplicate ${request.name}`} onClick={() => panel().startNew(request)} />
          <ConfirmButton variant="quiet" icon="trash" title={`Delete ${request.name}`} confirmLabel="Delete?" onConfirm={() => void panel().remove(request)} />
        </span>
      </div>
    )
  }

  const draftRow = (entry: Entry) => {
    const selected = () => panel().view() === 'requests' && panel().active() === entry
    return (
      <div class="api-row" data-selected={selected() ? '' : undefined}>
        <button type="button" class="api-row-main" aria-current={selected() ? 'true' : undefined} onClick={() => panel().select(entry)}>
          <MethodTag method={entry.draft().method} />
          <span class="api-row-name">{entry.draft().name}</span>
          <Show when={entry.dirty()}><span class="api-dirty" title="Not saved" /></Show>
        </button>
        <span class="api-row-actions">
          <IconButton icon="x" size={12} title={`Discard ${entry.draft().name}`} onClick={() => panel().discard(entry)} />
        </span>
      </div>
    )
  }

  const menuItems = (request: ApiRequest): ContextMenuItem[] => [
    { label: 'Open', icon: 'send', onSelect: () => panel().open(request) },
    { label: 'Duplicate', icon: 'copy', onSelect: () => panel().startNew(request) },
    'separator',
    { label: 'Delete', icon: 'trash', danger: true, confirm: 'Delete? Press again', onSelect: () => void panel().remove(request) },
  ]

  return (
    <div class="api-list">
      <div class="api-list-head">
        <SegmentedControl<View> options={[{ value: 'requests', label: 'Requests' }, { value: 'variables', label: 'Variables' }]} value={panel().view()} onChange={(v) => panel().setView(v)} />
        <IconButton icon="plus" title="New request" onClick={() => panel().startNew()} />
      </div>
      <input class="g-input api-filter" placeholder="Filter requests…" aria-label="Filter requests" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
      <div class="api-rows" role="list">
        <Show when={panel().listError()}>{(message) => <p class="api-list-note" data-error>{message()}</p>}</Show>
        <Show when={drafts().length}>
          <div class="g-label api-section">Unsaved</div>
          <For each={drafts()}>{draftRow}</For>
        </Show>
        <Show when={own().length}>
          <div class="g-label api-section">This worktree</div>
          <For each={own()}>{(r) => row(r, false)}</For>
        </Show>
        <Show when={groups().length}>
          <div class="g-label api-section">Project</div>
          <For each={groups()}>
            {(group) => (
              <>
                <Show when={group.folder}>
                  <div class="api-folder"><Icon name="folder" size={12} /> {group.folder}</div>
                </Show>
                <For each={group.requests}>{(r) => row(r, !!group.folder)}</For>
              </>
            )}
          </For>
        </Show>
        <Show when={nothing()}>
          <p class="api-list-note">Nothing saved yet. Write a request and Save it to keep it for the project, or just this worktree.</p>
        </Show>
      </div>
      <Show when={menu()}>{(at) => <ContextMenu x={at().x} y={at().y} items={menuItems(at().row)} onClose={() => setMenu(null)} />}</Show>
    </div>
  )
}
