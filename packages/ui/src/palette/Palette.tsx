import { batch, createEffect, createMemo, createSignal, For, on, Show, untrack } from 'solid-js'
import { Portal } from 'solid-js/web'
import { messageOf } from '../errors.ts'
import { Badge, Icon, Kbd } from '../kit.tsx'
import { commandRows, type Command, type CommandContext, type CommandRow, type SearchItem } from './commands.ts'
import { createSearch } from './search.ts'
import './palette.css'

/**
 * ⌘K: every command that applies to `context`, narrowed by typing. A group opens a frame of its own
 * commands and a search a frame of its answers, and Esc steps back a frame or closes at the root.
 * `at` opens straight at a group's or a search's frame.
 */
export function Palette<C extends CommandContext>(props: {
  commands: readonly Command<C>[]
  context: C
  at?: string | null
  /** The keys that run a command outside the palette, e.g. `⌘⇧D`, shown on its row. */
  shortcut?(command: Command<C>): string | undefined
  onClose(): void
}) {
  const [frames, setFrames] = createSignal<string[]>(props.at ? [props.at] : [])
  const [query, setQuery] = createSignal('')
  const [cursor, setCursor] = createSignal(0)
  const [error, setError] = createSignal<string | null>(null)
  const [running, setRunning] = createSignal(false)
  const context = untrack(() => props.context)
  const frame = () => props.commands.find((c) => c.id === frames().at(-1)) ?? null
  const search = createMemo(() => {
    const shown = frame()
    return shown?.kind === 'search' ? shown : null
  })
  const answer = createSearch(search, query, context)
  const rows = createMemo(() => (search() ? [] : commandRows(props.commands, context, frame()?.id ?? null, query())))
  const items = () => answer()?.items ?? []
  const count = () => (search() ? items().length : rows().length)
  const note = () => {
    if (search()) return answer() ? 'No matches.' : 'Searching…'
    return query().trim() ? 'No matching commands.' : 'Nothing to do here.'
  }
  let input!: HTMLInputElement
  let list!: HTMLDivElement

  createEffect(on(answer, () => {
    setCursor(0)
    list.scrollTop = 0
  }, { defer: true }))

  const reset = (text = '') => {
    setQuery(text)
    setCursor(0)
    setError(null)
    input.value = text
    list.scrollTop = 0
  }
  const move = (by: number) => {
    const total = count()
    if (!total) return
    const next = (cursor() + by + total) % total
    setCursor(next)
    list.children[next]?.scrollIntoView?.({ block: 'nearest' })
  }
  const back = () => {
    if (!frames().length) return props.onClose()
    batch(() => {
      setFrames((stack) => stack.slice(0, -1))
      reset()
    })
  }
  const attempt = async (act: () => void | Promise<void>) => {
    if (running()) return
    setError(null)
    setRunning(true)
    try {
      await act()
      props.onClose()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setRunning(false)
    }
  }
  const choose = (row: CommandRow<C> | undefined) => {
    if (!row || running()) return
    const { command } = row
    if (command.kind === 'action') return attempt(() => command.run(context))
    batch(() => {
      setFrames((stack) => [...stack, command.id])
      reset()
    })
  }
  const pick = (item: SearchItem | undefined) => {
    const shown = search()
    if (item && !item.disabled && shown) return attempt(() => shown.select(item, context))
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') back()
    else if (event.key === 'ArrowDown') move(1)
    else if (event.key === 'ArrowUp') move(-1)
    else if (event.key === 'Enter') void (search() ? pick(items()[cursor()]) : choose(rows()[cursor()]))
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
            placeholder={search()?.placeholder ?? frame()?.title ?? 'Type a command…'}
            aria-label="Command"
            role="combobox"
            aria-expanded="true"
            aria-controls="g-palette-list"
            spellcheck={false}
            autocomplete="off"
            onInput={(e) => reset(e.currentTarget.value)}
          />
          <div class="g-palette-list" id="g-palette-list" role="listbox" aria-label={search() ? 'Results' : 'Commands'} ref={list}>
            <Show
              when={search()}
              fallback={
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
                        <Show when={props.shortcut?.(row.command)}>{(keys) => <Kbd>{keys()}</Kbd>}</Show>
                        <Show when={row.command.kind !== 'action'}><Icon name="chevron-right" size={12} /></Show>
                      </span>
                    </div>
                  )}
                </For>
              }
            >
              <For each={items()}>
                {(item, index) => (
                  <div
                    class="g-palette-row"
                    role="option"
                    aria-selected={index() === cursor()}
                    aria-disabled={item.disabled ? 'true' : undefined}
                    onMouseMove={() => setCursor(index())}
                    onClick={() => void pick(item)}
                  >
                    <span class="g-palette-title">{item.title}</span>
                    <Show when={item.subtitle}><span class="g-palette-hint">{item.subtitle}</span></Show>
                    <Show when={item.badge}>{(badge) => <span class="g-palette-end"><Badge tone="muted">{badge()}</Badge></span>}</Show>
                  </div>
                )}
              </For>
            </Show>
          </div>
          <Show when={error() ?? answer()?.error}>{(message) => <div class="g-palette-note" role="alert">{message()}</div>}</Show>
          <Show when={!count() && !answer()?.error}>
            <div class="g-palette-note">{note()}</div>
          </Show>
        </div>
      </div>
    </Portal>
  )
}
