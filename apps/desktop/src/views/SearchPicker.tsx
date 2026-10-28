import { createMemo, createSignal, For, Show, type JSX } from 'solid-js'
import { Icon } from '@gouda/ui/kit.tsx'

const LIMIT = 50

/**
 * A search box over `items` with a keyboard-driven list under it, which collapses to the item picked. An item matches
 * when every word typed is in one of its `fields`. With `onQuery`, the search happens elsewhere and `items` are what it found.
 */
export function SearchPicker<T>(props: {
  items: T[]
  fields(item: T): string[]
  row(item: T): JSX.Element
  picked: T | null
  onPick(item: T | null): void
  placeholder: string
  /** Shown instead of the search when there's nothing to pick. */
  none: string
  /** What no match says, given what was typed. */
  noMatch(query: string): string
  onQuery?(query: string): void
}) {
  const [query, setQuery] = createSignal('')
  const [active, setActive] = createSignal(0)
  let input: HTMLInputElement | undefined

  const found = createMemo(() => {
    if (props.onQuery) return props.items
    const terms = query().toLowerCase().split(/\s+/).filter(Boolean)
    return props.items.filter((item) => {
      const haystack = props.fields(item).join(' ').toLowerCase()
      return terms.every((t) => haystack.includes(t))
    })
  })
  const shown = () => found().slice(0, LIMIT)

  const choose = (item: T | undefined) => {
    if (item === undefined) return
    props.onPick(item)
    setQuery('')
    setActive(0)
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((i) => Math.min(Math.max(i + step, 0), shown().length - 1))
      document.querySelectorAll('.pick-row')[active()]?.scrollIntoView?.({ block: 'nearest' })
    } else if (event.key === 'Enter') {
      event.preventDefault()
      choose(shown()[active()])
    } else if (event.key === 'Escape' && query()) {
      event.stopPropagation()
      setQuery('')
    }
  }

  return (
    <Show
      when={props.picked}
      fallback={
        <Show when={props.items.length || props.onQuery} fallback={<span class="g-field-hint">{props.none}</span>}>
          <div class="picker">
            <input
              ref={(el) => {
                input = el
                requestAnimationFrame(() => el.focus())
              }}
              class="g-input"
              placeholder={props.placeholder}
              value={query()}
              onInput={(e) => { setQuery(e.currentTarget.value); setActive(0); props.onQuery?.(e.currentTarget.value) }}
              onKeyDown={onKey}
            />
            <div class="pick-list" role="listbox">
              <For each={shown()} fallback={<span class="g-field-hint pick-empty">{props.noMatch(query())}</span>}>
                {(item, i) => (
                  <button
                    type="button"
                    role="option"
                    class="pick-row"
                    aria-selected={i() === active()}
                    onMouseEnter={() => setActive(i())}
                    onClick={() => choose(item)}
                  >
                    {props.row(item)}
                  </button>
                )}
              </For>
              <Show when={found().length > LIMIT}>
                <span class="g-field-hint pick-empty">{found().length - LIMIT} more. Keep typing to narrow it down.</span>
              </Show>
            </div>
          </div>
        </Show>
      }
    >
      {(picked) => (
        <div class="pick-row pick-picked">
          {props.row(picked())}
          <button type="button" class="pick-clear" aria-label="Choose a different one" onClick={() => { props.onPick(null); queueMicrotask(() => input?.focus()) }}>
            <Icon name="x" size={12} />
          </button>
        </div>
      )}
    </Show>
  )
}
