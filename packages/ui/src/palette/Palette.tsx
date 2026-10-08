import { createMemo, createSignal, For, Show } from 'solid-js'
import { Portal } from 'solid-js/web'
import { messageOf } from '../errors.ts'
import { Icon, Kbd } from '../kit.tsx'
import { commandRows, type Command, type CommandContext, type CommandRow } from './commands.ts'
import './palette.css'

/**
 * ⌘K: every command that applies to `context`, narrowed by typing. A group opens a frame of its own
 * commands, and Esc steps back a frame or closes at the root. `at` opens straight at a group's frame.
 */
export function Palette<C extends CommandContext>(props: { commands: readonly Command<C>[]; context: C; at?: string | null; onClose(): void }) {
  const [frames, setFrames] = createSignal<string[]>(props.at ? [props.at] : [])
  const [query, setQuery] = createSignal('')
  const [cursor, setCursor] = createSignal(0)
  const [error, setError] = createSignal<string | null>(null)
  const [running, setRunning] = createSignal(false)
  const frame = () => props.commands.find((c) => c.id === frames().at(-1)) ?? null
  const rows = createMemo(() => commandRows(props.commands, props.context, frame()?.id ?? null, query()))
  let input!: HTMLInputElement
  let list!: HTMLDivElement

  const reset = (text = '') => {
    setQuery(text)
    setCursor(0)
    setError(null)
    input.value = text
    list.scrollTop = 0
  }
  const move = (by: number) => {
    const count = rows().length
    if (!count) return
    const next = (cursor() + by + count) % count
    setCursor(next)
    list.children[next]?.scrollIntoView?.({ block: 'nearest' })
  }
  const back = () => {
    if (!frames().length) return props.onClose()
    setFrames((stack) => stack.slice(0, -1))
    reset()
  }
  const choose = async (row: CommandRow<C> | undefined) => {
    if (!row || running()) return
    const { command } = row
    if (command.kind === 'group') {
      setFrames((stack) => [...stack, command.id])
      return reset()
    }
    if (command.kind !== 'action') return
    setError(null)
    setRunning(true)
    try {
      await command.run(props.context)
      props.onClose()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setRunning(false)
    }
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') back()
    else if (event.key === 'ArrowDown') move(1)
    else if (event.key === 'ArrowUp') move(-1)
    else if (event.key === 'Enter') void choose(rows()[cursor()])
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <Portal>
      <div class="g-overlay g-palette-overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
        <div class="g-palette" role="dialog" aria-label="Command palette" onKeyDown={onKey}>
          <input
            ref={(el) => {
              input = el
              requestAnimationFrame(() => el.focus())
            }}
            class="g-input g-palette-input"
            placeholder={frame()?.title ?? 'Type a command…'}
            aria-label="Command"
            role="combobox"
            aria-expanded="true"
            aria-controls="g-palette-list"
            spellcheck={false}
            autocomplete="off"
            onInput={(e) => {
              setQuery(e.currentTarget.value)
              setCursor(0)
              setError(null)
              list.scrollTop = 0
            }}
          />
          <div class="g-palette-list" id="g-palette-list" role="listbox" aria-label="Commands" ref={list}>
            <For each={rows()}>
              {(row, index) => (
                <div
                  class="g-palette-row"
                  role="option"
                  aria-selected={index() === cursor()}
                  onMouseMove={() => setCursor(index())}
                  onClick={() => void choose(row)}
                >
                  <Show when={row.trail.length}><span class="g-palette-trail">{row.trail.join(' › ')} ›</span></Show>
                  <span class="g-palette-title">{row.command.title}</span>
                  <Show when={row.command.hint}><span class="g-palette-hint">{row.command.hint}</span></Show>
                  <span class="g-palette-end">
                    <Show when={row.command.shortcut}>{(keys) => <Kbd>{keys()}</Kbd>}</Show>
                    <Show when={row.command.kind === 'group'}><Icon name="chevron-right" size={12} /></Show>
                  </span>
                </div>
              )}
            </For>
          </div>
          <Show when={error()}>{(message) => <div class="g-palette-note" role="alert">{message()}</div>}</Show>
          <Show when={!rows().length}>
            <div class="g-palette-note">{query().trim() ? 'No matching commands.' : 'Nothing to do here.'}</div>
          </Show>
        </div>
      </div>
    </Portal>
  )
}
