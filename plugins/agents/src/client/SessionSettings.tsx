import { createSignal, For, onCleanup, Show } from 'solid-js'
import type { SessionChoice } from '@gouda/protocol/domain.ts'
import { Icon, Menu, MenuItem } from '@gouda/ui/kit.tsx'

/** How long picking has to stop before the pick goes to Claude. */
export const SETTLE_MS = 400

export type SettingKey = 'mode' | 'model' | 'effort'

/**
 * A session setting the user steps through or picks from. A pick shows at once and goes to Claude once picking has
 * stopped for a moment, so stepping past a setting, such as Bypass permissions, on the way to another never applies it.
 * `apply` resolving false puts back what Claude runs with.
 */
export function createSetting(current: () => string | undefined, apply: (value: string) => Promise<boolean> | boolean) {
  const [picked, setPicked] = createSignal<string | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined
  let sent: string | null = null
  let applying: Promise<unknown> = Promise.resolve()

  /** Sends the pick now rather than once picking settles, and resolves once Claude has it. */
  const flush = (): Promise<unknown> => {
    clearTimeout(timer)
    const value = picked()
    if (value == null || value === sent) return applying
    sent = value
    applying = applying.then(async () => {
      if (value !== current()) await apply(value)
      sent = null
      if (picked() === value) setPicked(null)
    })
    return applying
  }
  onCleanup(() => void flush())

  return {
    shown: () => picked() ?? current(),
    /** Whether a pick hasn't reached Claude yet. */
    pending: () => picked() != null,
    pick(value: string) {
      setPicked(value)
      clearTimeout(timer)
      timer = setTimeout(() => void flush(), SETTLE_MS)
    },
    flush,
  }
}

type PillProps = {
  /** What the setting is, as its pill and tooltip name it. */
  label: string
  value: string | undefined
  choices: SessionChoice[]
  /** How a choice reads on the pill. */
  name?(choice: SessionChoice): string
  /** Why the setting can't change, when it can't. */
  fixed?: string
  danger?: boolean
  onPick(id: string): void
}

const nameOf = (props: PillProps, id: string | undefined) => {
  const choice = props.choices.find((c) => c.id === id)
  return choice ? (props.name?.(choice) ?? choice.name) : (id ?? '')
}

/** A setting that steps to its next choice on click, or back to the one before on shift-click. */
export function CyclePill(props: PillProps) {
  const step = (by: number) => {
    const at = props.choices.findIndex((c) => c.id === props.value)
    return props.choices[(at + by + props.choices.length) % props.choices.length]!
  }
  return (
    <button
      type="button"
      class="setting-pill"
      aria-label={`${props.label}: ${nameOf(props, props.value)}`}
      title={props.fixed ?? `${props.label}: ${nameOf(props, props.value)}. Click for ${nameOf(props, step(1).id)}, shift-click for ${nameOf(props, step(-1).id)}.`}
      disabled={props.fixed != null}
      data-danger={props.danger ? '' : undefined}
      onClick={(e) => props.onPick(step(e.shiftKey ? -1 : 1).id)}
    >
      <span class="setting-key">{props.label.toLowerCase()}</span>
      {nameOf(props, props.value)}
    </button>
  )
}

/** A setting with too many choices to step through, picked from a menu that opens above it. */
export function MenuPill(props: PillProps) {
  const [open, setOpen] = createSignal(false)
  let anchor: HTMLDivElement | undefined
  let button: HTMLButtonElement | undefined
  const items = () => [...(anchor?.querySelectorAll<HTMLButtonElement>('.g-menu-item') ?? [])]

  const onDown = (event: MouseEvent) => {
    if (anchor && !anchor.contains(event.target as Node)) close()
  }
  const show = () => {
    setOpen(true)
    window.addEventListener('mousedown', onDown, true)
    const at = props.choices.findIndex((c) => c.id === props.value)
    requestAnimationFrame(() => items()[Math.max(at, 0)]?.focus())
  }
  const close = (refocus = false) => {
    setOpen(false)
    window.removeEventListener('mousedown', onDown, true)
    if (refocus) button?.focus()
  }
  onCleanup(() => window.removeEventListener('mousedown', onDown, true))

  const onKey = (event: KeyboardEvent) => {
    if (!open()) return
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      return close(event.key === 'Escape')
    }
    const all = items()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key]
    if (next === undefined || !all.length) return
    event.preventDefault()
    all[(next + all.length) % all.length]!.focus()
  }

  return (
    <div class="setting-anchor" ref={anchor} onKeyDown={onKey}>
      <button
        ref={button}
        type="button"
        class="setting-pill"
        aria-label={`${props.label}: ${nameOf(props, props.value)}`}
        aria-haspopup="menu"
        aria-expanded={open()}
        title={props.fixed ?? props.choices.find((c) => c.id === props.value)?.description ?? props.label}
        disabled={props.fixed != null}
        onClick={() => (open() ? close() : show())}
      >
        <span class="setting-key">{props.label.toLowerCase()}</span>
        {nameOf(props, props.value)}
        <Icon name="chevron-up" size={9} stroke={3} />
      </button>
      <Show when={open()}>
        <div class="setting-menu">
          <Menu>
            <For each={props.choices}>
              {(choice) => (
                <MenuItem
                  role="menuitemradio"
                  title={choice.description}
                  aria-checked={choice.id === props.value}
                  onClick={() => {
                    close(true)
                    props.onPick(choice.id)
                  }}
                >
                  <span class="setting-choice">{choice.name}</span>
                  <Show when={choice.id === props.value}><Icon name="check" size={12} /></Show>
                </MenuItem>
              )}
            </For>
          </Menu>
        </div>
      </Show>
    </div>
  )
}
