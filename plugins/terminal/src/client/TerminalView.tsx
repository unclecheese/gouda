import { createEffect, createSignal, For, Match, on, onCleanup, Show, Switch, type JSX } from 'solid-js'
import { Button, EmptyState, Icon, Spinner } from '@gouda/ui/kit.tsx'
import type { Terminal } from '../contract.ts'
import type { TerminalApi } from './api.ts'
import { XtermPane } from './XtermPane.tsx'
import './terminal.css'

export function TerminalView(props: {
  api: TerminalApi
  worktreeId: string
  onError(error: unknown): void
  /** The terminal to show, such as one just opened elsewhere. */
  showId?: string | null
  /** Opens a terminal when the worktree has none. */
  autoStart?: boolean
  /** Hears that the last terminal was closed. */
  onEmpty?(): void
  /** Controls at the end of the tab strip. */
  actions?: JSX.Element
}) {
  const [terminals, setTerminals] = createSignal<Terminal[] | null>(null)
  const [activeId, setActiveId] = createSignal<string | null>(null)
  const [starting, setStarting] = createSignal(false)
  const active = () => terminals()?.find((t) => t.id === activeId()) ?? terminals()?.[0] ?? null
  // Only a worktree's first read starts a terminal, so one closed while others load isn't put back.
  let firstRead = true

  const load = async () => {
    const worktreeId = props.worktreeId
    try {
      const list = await props.api.get<Terminal[]>(`/v1/terminals?worktreeId=${worktreeId}`)
      if (worktreeId !== props.worktreeId) return
      if (firstRead && !list.length && props.autoStart) void create()
      setTerminals(list)
      firstRead = false
    } catch (error) {
      props.onError(error)
    }
  }
  createEffect(on(() => props.worktreeId, () => {
    setTerminals(null)
    setActiveId(props.showId ?? null)
    firstRead = true
    void load()
  }))
  createEffect(on(() => props.showId, (id) => {
    if (!id) return
    setActiveId(id)
    void load()
  }, { defer: true }))
  onCleanup(props.api.on('terminals:changed', (payload: { worktreeId: string }) => {
    if (payload.worktreeId === props.worktreeId) void load()
  }))

  const create = async () => {
    setStarting(true)
    try {
      const terminal = await props.api.post<Terminal>(`/v1/worktrees/${props.worktreeId}/terminals`, {})
      setTerminals((list) => [...(list ?? []).filter((t) => t.id !== terminal.id), terminal])
      setActiveId(terminal.id)
    } catch (error) {
      props.onError(error)
    } finally {
      setStarting(false)
    }
  }
  const close = async (id: string) => {
    const list = terminals() ?? []
    const index = list.findIndex((t) => t.id === id)
    if (activeId() === id || (!activeId() && index === 0)) setActiveId(list[index + 1]?.id ?? list[index - 1]?.id ?? null)
    setTerminals(list.filter((t) => t.id !== id))
    if (list.length === 1) props.onEmpty?.()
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
          <Show when={props.actions}><div class="tabstrip-actions">{props.actions}</div></Show>
        </div>
      </Show>
      <Show
        when={active()}
        keyed
        fallback={
          <Switch>
            <Match when={starting()}><div class="terminal-starting"><Spinner /></div></Match>
            <Match when={terminals()}>
              <EmptyState
                icon="terminal"
                title="No terminals"
                body="Open a login shell in this worktree."
                action={<Button variant="filled" icon="plus" onClick={() => void create()}>new terminal</Button>}
              />
            </Match>
          </Switch>
        }
      >
        {(terminal) => <XtermPane url={props.api.socketUrl(`/v1/terminals/${terminal.id}/stream`)} />}
      </Show>
    </div>
  )
}
