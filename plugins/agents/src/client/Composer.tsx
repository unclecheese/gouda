import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { BYPASS_PERMISSIONS, permissionModeName, type PermissionMode } from '@gouda/protocol/domain.ts'
import { Icon } from '@gouda/ui/kit.tsx'
import type { AgentCommand } from '../contract/events.ts'

export type ComposerHandle = { focus(): void }

export function Composer(props: {
  placeholder: string
  closed?: boolean
  running: boolean
  commands?: AgentCommand[]
  /** The text being written, when the caller keeps it, e.g. so it outlives the composer. */
  draft?: string
  onDraft?(text: string): void
  /** The permission mode Claude runs the session in, and the ones it offers. */
  mode?: string
  modes?: PermissionMode[]
  /** Absent shows the mode without letting it change; false when the mode didn't change, which puts the picker back. */
  onMode?(mode: string): Promise<boolean> | boolean
  onSend(text: string): Promise<boolean> | boolean
  onInterrupt(): void
  ref?: (handle: ComposerHandle) => void
}) {
  const [local, setLocal] = createSignal('')
  const draft = () => props.draft ?? local()
  const setDraft = (text: string) => (props.onDraft ? props.onDraft(text) : setLocal(text))
  const [active, setActive] = createSignal(0)
  const [dismissed, setDismissed] = createSignal(false)
  let textarea: HTMLTextAreaElement | undefined
  props.ref?.({ focus: () => textarea?.focus() })

  const resize = () => {
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 240)}px`
  }
  createEffect(() => {
    draft()
    resize()
  })

  const matches = createMemo(() => {
    const typed = /^\/(\S*)$/.exec(draft())?.[1]
    if (typed == null || dismissed()) return []
    const query = typed.toLowerCase()
    const all = props.commands ?? []
    return [
      ...all.filter((c) => c.name.toLowerCase().startsWith(query)),
      ...all.filter((c) => !c.name.toLowerCase().startsWith(query) && c.name.toLowerCase().includes(query)),
    ]
  })

  const complete = (command: AgentCommand | undefined) => {
    if (!command || !textarea) return
    const text = `/${command.name} `
    setDraft(text)
    textarea.value = text
    textarea.setSelectionRange(text.length, text.length)
    textarea.focus()
  }

  const edit = (value: string) => {
    setDraft(value)
    setActive(0)
    setDismissed(false)
  }

  const blocked = () => (props.closed ? 'This session is closed' : !draft().trim() ? 'Type a message' : null)

  const send = async () => {
    if (blocked()) return
    if (await props.onSend(draft().trim())) setDraft('')
  }

  const onKey = (event: KeyboardEvent) => {
    const open = matches().length > 0
    if (open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((i) => (i + step + matches().length) % matches().length)
      document.querySelectorAll('.command-row')[active()]?.scrollIntoView?.({ block: 'nearest' })
    } else if (open && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.isComposing))) {
      event.preventDefault()
      complete(matches()[active()])
    } else if (open && event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setDismissed(true)
    } else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      void send()
    } else if (event.key === 'Escape' && props.running) {
      event.preventDefault()
      props.onInterrupt()
    }
  }

  return (
    <div class="composer-wrap">
      <Show when={matches().length}>
        <div class="command-list" role="listbox" aria-label="Commands">
          <For each={matches()}>
            {(command, i) => (
              <div
                role="option"
                class="command-row"
                aria-selected={i() === active()}
                onMouseEnter={() => setActive(i())}
                onMouseDown={(e) => { e.preventDefault(); complete(command) }}
              >
                <span class="command-name">/{command.name}</span>
                <Show when={command.hint}><span class="command-hint">{command.hint}</span></Show>
                <span class="command-description">{command.description}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
      <div class="composer">
        <Show when={props.mode === BYPASS_PERMISSIONS}>
          <div class="mode-warning" role="alert">Bypass permissions: Claude runs commands and edits files without asking.</div>
        </Show>
        <div class="composer-input">
          <span class="glyph">›</span>
          <textarea
            ref={textarea}
            rows={2}
            value={draft()}
            placeholder={props.placeholder}
            disabled={props.closed}
            spellcheck={false}
            aria-label="Prompt"
            onInput={(e) => edit(e.currentTarget.value)}
            onKeyDown={onKey}
          />
        </div>
        <div class="composer-bar">
          <button type="button" class="attach-pill" title="Attach files (coming soon)"><Icon name="paperclip" size={12} stroke={2.2} />attach</button>
          <Show when={props.mode && props.modes?.length}>
            <select
              class="mode-pill"
              aria-label="Permission mode"
              title={props.onMode ? 'Permission mode' : 'A workflow step’s session keeps the permission mode its step runs in.'}
              value={props.mode}
              disabled={!props.onMode || props.closed}
              data-danger={props.mode === BYPASS_PERMISSIONS ? '' : undefined}
              onChange={async (e) => {
                const picker = e.currentTarget
                if ((await props.onMode?.(picker.value)) === false) picker.value = props.mode ?? ''
              }}
            >
              <For each={props.modes}>
                {(mode) => <option value={mode.id} title={mode.description}>{permissionModeName(mode)}{mode.id === BYPASS_PERMISSIONS ? ' (dangerous)' : ''}</option>}
              </For>
            </select>
          </Show>
          <span class="composer-hint">
            {props.closed ? blocked() : `${blocked() ?? (props.running ? '⏎ queue' : '⏎ send')} · ⇧⏎ newline · esc interrupt`}
          </span>
          <button
            type="button"
            class="g-button send"
            data-variant={blocked() ? 'quiet' : 'filled'}
            aria-label="Send"
            aria-disabled={blocked() != null}
            title={blocked() ?? (props.running ? 'Send. Claude takes it after this turn' : 'Send')}
            onClick={() => void send()}
          >
            send <span>⏎</span>
          </button>
        </div>
      </div>
    </div>
  )
}
