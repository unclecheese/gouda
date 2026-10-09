import { createSignal, For, Show } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { Icon } from '@gouda/ui/kit.tsx'
import { UsageLine } from '@gouda/ui/usage.tsx'

export function SessionTabs(props: {
  sessions: Session[]
  activeId: string | null
  onSelect(id: string): void
  onNew(): void
  onClose(id: string): void
  onRename(id: string, title: string): void
  /** Shows the workflow run a session's turns belong to. */
  onOpenOrigin?(session: Session): void
}) {
  const [editing, setEditing] = createSignal<string | null>(null)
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
            title={editing() === session.id ? undefined : session.title}
            onClick={() => props.onSelect(session.id)}
            onDblClick={() => setEditing(session.id)}
            onAuxClick={(e) => e.button === 1 && props.onClose(session.id)}
          >
            <span class="tab-dot" data-state={session.state} />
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
    </div>
  )
}
