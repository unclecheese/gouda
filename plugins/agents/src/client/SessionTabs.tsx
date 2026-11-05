import { createSignal, For, Show } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { ContextMenu, Icon, type ContextMenuItem } from '@gouda/ui/kit.tsx'
import { UsageLine } from '@gouda/ui/usage.tsx'

export function SessionTabs(props: {
  sessions: Session[]
  activeId: string | null
  onSelect(id: string): void
  onNew(): void
  onClose(id: string): void
  onRename(id: string, title: string): void
  /** Starts a session carrying on from this one's conversation. Absent leaves Fork out of the tab's menu. */
  onFork?(id: string): void
  /** Shows the workflow run a session's turns belong to. */
  onOpenOrigin?(session: Session): void
}) {
  const [editing, setEditing] = createSignal<string | null>(null)
  /** A tab behind the active one with a turn ended since it was last looked at. */
  const unread = (session: Session) => session.unread === true && session.id !== props.activeId
  const [menu, setMenu] = createSignal<{ x: number; y: number; items: ContextMenuItem[] } | null>(null)
  const menuFor = (session: Session): ContextMenuItem[] => [
    { label: 'Rename', icon: 'square-pen', onSelect: () => setEditing(session.id) },
    ...(props.onFork ? [{
      label: 'Fork', icon: 'git-fork' as const, disabled: !canFork(session),
      title: canFork(session) ? 'Start a session that carries on from this conversation' : session.state === 'running' ? 'Claude is still working' : 'There’s no conversation to fork yet',
      onSelect: () => props.onFork!(session.id),
    }] : []),
    'separator',
    { label: 'Close', icon: 'x', onSelect: () => props.onClose(session.id) },
  ]
  const active = () => props.sessions.find((session) => session.id === props.activeId)

  const finish = (session: Session, value: string | null) => {
    if (editing() !== session.id) return
    setEditing(null)
    const title = value?.trim()
    if (title && title !== session.title) props.onRename(session.id, title)
  }

  return (
    <div class="tabstrip" role="tablist" aria-label="Sessions">
      <For each={props.sessions}>
        {(session) => (
          <div
            class="tab"
            role="tab"
            aria-selected={props.activeId === session.id}
            data-active={props.activeId === session.id ? '' : undefined}
            data-unread={unread(session) ? '' : undefined}
            title={editing() === session.id ? undefined : session.title}
            onClick={() => props.onSelect(session.id)}
            onDblClick={() => setEditing(session.id)}
            onAuxClick={(e) => e.button === 1 && props.onClose(session.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({ x: e.clientX, y: e.clientY, items: menuFor(session) })
            }}
          >
            <span class="tab-dot" data-state={session.state} data-unread={unread(session) && session.state === 'idle' ? '' : undefined} />
            <Show when={editing() === session.id} fallback={<span class="tab-name">{session.title}</span>}>
              <input
                class="tab-edit"
                aria-label="Session title"
                value={session.title}
                ref={(el) => queueMicrotask(() => { el.focus(); el.select() })}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') finish(session, e.currentTarget.value)
                  else if (e.key === 'Escape') finish(session, null)
                }}
                onBlur={(e) => finish(session, e.currentTarget.value)}
              />
            </Show>
            <Show when={session.origin?.kind === 'workflow'}>
              <button type="button" class="tab-badge" title="Open the workflow run" onClick={(e) => { e.stopPropagation(); props.onOpenOrigin?.(session) }}>
                Workflow
              </button>
            </Show>
            <Show when={session.origin?.kind === 'guide'}>
              <span class="tab-badge" title="Writing the pull request's review guide">Guide</span>
            </Show>
            <button type="button" class="tab-close" title="Close session (⌘W)" onClick={(e) => { e.stopPropagation(); props.onClose(session.id) }}>
              <Icon name="x" size={10} stroke={2.4} />
            </button>
          </div>
        )}
      </For>
      <button type="button" class="tab-add" title="New session (⌘T)" onClick={() => props.onNew()}>
        <Icon name="plus" size={14} stroke={2.2} />
      </button>
      <UsageLine class="session-usage" usage={active()?.usage} context={active()?.contextWindow} />
      <Show when={menu()}>{(m) => <ContextMenu x={m().x} y={m().y} items={m().items} onClose={() => setMenu(null)} />}</Show>
    </div>
  )
}

/** A session has something to fork once Claude has had a prompt in it, and while it isn't mid-turn. */
export const canFork = (session: Session): boolean => session.acpSessionId != null && session.state !== 'running' && session.state !== 'needs_input'
