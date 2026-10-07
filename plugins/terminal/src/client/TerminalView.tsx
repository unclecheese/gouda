import { createEffect, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { Button, EmptyState, Icon } from '@gouda/ui/kit.tsx'
import type { Terminal } from '../contract.ts'
import type { TerminalApi } from './api.ts'
import { XtermPane } from './XtermPane.tsx'
import './terminal.css'

export function TerminalView(props: { api: TerminalApi; worktreeId: string; onError(error: unknown): void; initialId?: string | null }) {
  const [terminals, setTerminals] = createSignal<Terminal[] | null>(null)
  const [activeId, setActiveId] = createSignal<string | null>(null)
  const active = () => terminals()?.find((t) => t.id === activeId()) ?? terminals()?.[0] ?? null

  const load = async () => {
    try {
      setTerminals(await props.api.get<Terminal[]>(`/v1/terminals?worktreeId=${props.worktreeId}`))
    } catch (error) {
      props.onError(error)
    }
  }
  createEffect(on(() => props.worktreeId, () => {
    setTerminals(null)
    setActiveId(props.initialId ?? null)
    void load()
  }))
  onCleanup(props.api.on('terminals:changed', (payload: { worktreeId: string }) => {
    if (payload.worktreeId === props.worktreeId) void load()
  }))

  const create = async () => {
    try {
      const terminal = await props.api.post<Terminal>(`/v1/worktrees/${props.worktreeId}/terminals`, {})
      setTerminals((list) => [...(list ?? []).filter((t) => t.id !== terminal.id), terminal])
      setActiveId(terminal.id)
    } catch (error) {
      props.onError(error)
    }
  }
  const close = async (id: string) => {
    const list = terminals() ?? []
    const index = list.findIndex((t) => t.id === id)
    if (activeId() === id || (!activeId() && index === 0)) setActiveId(list[index + 1]?.id ?? list[index - 1]?.id ?? null)
    setTerminals(list.filter((t) => t.id !== id))
    try {
      await props.api.del(`/v1/terminals/${id}`)
    } catch (error) {
      props.onError(error)
    }
  }

  return (
    <div class="terminal-tool">
      <Show when={terminals()?.length}>
        <div class="tabstrip" role="tablist" aria-label="Terminals">
          <For each={terminals()}>
            {(terminal, index) => (
              <div
                class="tab"
                role="tab"
                aria-selected={active()?.id === terminal.id}
                data-active={active()?.id === terminal.id ? '' : undefined}
                onClick={() => setActiveId(terminal.id)}
                onAuxClick={(e) => e.button === 1 && void close(terminal.id)}
              >
                <Icon name="terminal" size={12} />
                <span class="tab-name">{terminal.title} {index() + 1}{terminal.exited ? ' · exited' : ''}</span>
                <button type="button" class="tab-close" title="Close terminal" onClick={(e) => { e.stopPropagation(); void close(terminal.id) }}>
                  <Icon name="x" size={10} stroke={2.4} />
                </button>
              </div>
            )}
          </For>
          <button type="button" class="tab-add" title="New terminal" onClick={() => void create()}>
            <Icon name="plus" size={14} stroke={2.2} />
          </button>
        </div>
      </Show>
      <Show
        when={active()}
        keyed
        fallback={
          <Show when={terminals()}>
            <EmptyState
              icon="terminal"
              title="No terminals"
              body="Open a login shell in this worktree."
              action={<Button variant="filled" icon="plus" onClick={() => void create()}>new terminal</Button>}
            />
          </Show>
        }
      >
        {(terminal) => <XtermPane url={props.api.socketUrl(`/v1/terminals/${terminal.id}/stream`)} />}
      </Show>
    </div>
  )
}
