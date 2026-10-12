import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { BYPASS_PERMISSIONS, BYPASS_WARNING, permissionModeName, STEP_SETTINGS_FIXED, type PermissionMode, type SessionChoice } from '@gouda/protocol/domain.ts'
import { Icon } from '@gouda/ui/kit.tsx'
import type { AgentCommand } from '../contract/events.ts'
import { createSetting, CyclePill, MenuPill, type SettingKey } from './SessionSettings.tsx'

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
  /** The model Claude runs the session on, and the ones it offers. */
  model?: string
  models?: SessionChoice[]
  /** The effort Claude puts into a turn, and the levels the model offers. */
  effort?: string
  efforts?: SessionChoice[]
  /** Absent shows the settings without letting them change; false when one didn't change, which puts it back. */
  onSetting?(key: SettingKey, value: string): Promise<boolean> | boolean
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

  const setting = (key: SettingKey, current: () => string | undefined) =>
    createSetting(current, (value) => props.onSetting?.(key, value) ?? false)
  const mode = setting('mode', () => props.mode)
  const model = setting('model', () => props.model)
  const effort = setting('effort', () => props.effort)
  const fixed = () => (props.closed ? 'This session is closed' : props.onSetting ? undefined : STEP_SETTINGS_FIXED)

  const send = async () => {
    if (blocked()) return
    const text = draft().trim()
    const settling = [model, effort, mode].filter((s) => s.pending())
    if (settling.length) await Promise.all(settling.map((s) => s.flush()))
    if (await props.onSend(text)) setDraft('')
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
        <Show when={mode.shown() === BYPASS_PERMISSIONS}>
          <div class="mode-warning" role="alert">Bypass permissions: {BYPASS_WARNING}.</div>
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
          <Show when={props.closed}><span class="composer-hint">This session is closed</span></Show>
          <div class="composer-settings">
            <Show when={props.model && props.models?.length}>
              <MenuPill label="Model" value={model.shown()} choices={props.models!} name={modelName} fixed={fixed()} onPick={model.pick} />
            </Show>
            <Show when={props.effort && props.efforts?.length}>
              <CyclePill label="Effort" value={effort.shown()} choices={props.efforts!} name={(c) => c.name.toLowerCase()} fixed={fixed()} onPick={effort.pick} />
            </Show>
            <Show when={props.mode && props.modes?.length}>
              <CyclePill
                label="Mode"
                value={mode.shown()}
                choices={props.modes!}
                name={permissionModeName}
                fixed={fixed()}
                danger={mode.shown() === BYPASS_PERMISSIONS}
                onPick={mode.pick}
              />
            </Show>
          </div>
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

/** A model as its pill names it, without Claude's recommendation. */
const modelName = (model: SessionChoice): string => model.name.replace(/\s*\(recommended\)$/i, '')
