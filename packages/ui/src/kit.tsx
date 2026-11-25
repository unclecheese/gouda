import { createEffect, createSignal, For, on, onCleanup, onMount, Show, splitProps, type JSX, type ParentProps } from 'solid-js'
import { Portal } from 'solid-js/web'
import type { SessionState } from '@gouda/protocol/domain.ts'
import { messageOf } from './errors.ts'
import { Icon, type IconName } from './icons.tsx'
import './kit.css'

export { Icon, type IconName }

type ButtonAttrs = JSX.ButtonHTMLAttributes<HTMLButtonElement>

export function IconButton(props: ButtonAttrs & { icon: IconName; title: string; size?: number; accent?: boolean; active?: boolean }) {
  const [own, rest] = splitProps(props, ['icon', 'size', 'accent', 'active'])
  return (
    <button
      type="button"
      class="g-icon-button"
      aria-label={rest.title}
      data-accent={own.accent ? '' : undefined}
      data-active={own.active ? '' : undefined}
      {...rest}
    >
      <Icon name={own.icon} size={own.size ?? 15} />
    </button>
  )
}

export function Button(props: ButtonAttrs & { variant?: 'filled' | 'outline' | 'quiet' | 'danger'; icon?: IconName }) {
  const [own, rest] = splitProps(props, ['variant', 'icon', 'children'])
  return (
    <button type="button" class="g-button" data-variant={own.variant ?? 'outline'} {...rest}>
      <Show when={own.icon}>{(name) => <Icon name={name()} size={12} stroke={own.variant === 'filled' ? 2.8 : 2.2} />}</Show>
      {own.children}
    </button>
  )
}

/** A destructive action that asks twice: the first press arms it, a second press within 3s confirms. Blur or Esc disarms. */
export function ConfirmButton(props: ButtonAttrs & { confirmLabel: string; onConfirm(): void; skipConfirm?: boolean; variant?: 'filled' | 'outline' | 'quiet' | 'danger'; icon?: IconName }) {
  const [own, rest] = splitProps(props, ['confirmLabel', 'onConfirm', 'skipConfirm', 'variant', 'icon', 'children', 'onClick', 'onBlur', 'onKeyDown'])
  const [armed, setArmed] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  const disarm = () => {
    clearTimeout(timer)
    setArmed(false)
  }
  onCleanup(() => clearTimeout(timer))
  const press = () => {
    if (own.skipConfirm || armed()) {
      disarm()
      own.onConfirm()
      return
    }
    setArmed(true)
    timer = setTimeout(disarm, 3_000)
  }
  return (
    <button
      type="button"
      class="g-button"
      data-variant={armed() ? 'danger' : own.variant ?? 'outline'}
      data-armed={armed() ? '' : undefined}
      {...rest}
      onClick={press}
      onBlur={disarm}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && armed()) {
          e.stopPropagation()
          disarm()
        }
      }}
    >
      <Show when={!armed() && own.icon}>{(name) => <Icon name={name()} size={12} stroke={2.2} />}</Show>
      {armed() ? own.confirmLabel : own.children}
    </button>
  )
}

export function Pill(props: ParentProps<{ title?: string; style?: JSX.CSSProperties }>) {
  return <div class="g-pill" title={props.title} style={props.style}>{props.children}</div>
}

export function PillSegment(props: ParentProps) {
  return <div class="g-pill-segment">{props.children}</div>
}

export function PillAction(props: ButtonAttrs & { icon: IconName; title: string }) {
  const [own, rest] = splitProps(props, ['icon'])
  return (
    <button type="button" class="g-pill-action" aria-label={rest.title} {...rest}>
      <Icon name={own.icon} size={12} stroke={2.4} />
    </button>
  )
}

/**
 * A segment `working` has the orbit round it, for an agent working behind it. One `needsInput` has the needs-input dot,
 * for an agent waiting on you there, and otherwise one `unread` a dot for what an agent said there.
 */
export type SegmentOption<T extends string> = { value: T; label: JSX.Element; working?: boolean; needsInput?: boolean; unread?: boolean }

export function SegmentedControl<T extends string>(props: { options: SegmentOption<T>[]; value: T; onChange(value: T): void }) {
  return (
    <div class="g-segmented" role="tablist">
      <For each={props.options}>
        {(option) => (
          <button
            type="button"
            role="tab"
            class="g-segment"
            aria-selected={props.value === option.value}
            data-active={props.value === option.value ? '' : undefined}
            onClick={() => props.onChange(option.value)}
          >
            {option.label}
            <Show when={option.needsInput} fallback={<Show when={option.unread}><UnreadDot /></Show>}><StateDot state="needs_input" title="Needs input" /></Show>
            <Show when={option.working}><span class="g-orbit" /></Show>
          </button>
        )}
      </For>
    </div>
  )
}

const TAG_LABEL: Partial<Record<SessionState, string>> = { running: 'Running', needs_input: 'Needs input', error: 'Error' }

export function StateTag(props: { state: SessionState }) {
  return <Show when={TAG_LABEL[props.state]}>{(label) => <span class="g-tag" data-kind={props.state}>{label()}</span>}</Show>
}

/** Something an agent said that you haven't read yet. */
export function UnreadDot() {
  return <span class="g-dot g-unread" title="Unread" />
}

export function StateDot(props: { state: SessionState; title?: string }) {
  return <span class="g-dot" data-state={props.state} title={props.title} />
}

export function EmptyState(props: { icon: IconName; title: string; body?: JSX.Element; action?: JSX.Element }) {
  return (
    <div class="g-empty">
      <div class="g-empty-icon"><Icon name={props.icon} size={18} /></div>
      <div class="g-empty-title">{props.title}</div>
      <Show when={props.body}><div class="g-empty-body">{props.body}</div></Show>
      {props.action}
    </div>
  )
}

export function ComingSoon(props: { icon: IconName; title: string }) {
  return <EmptyState icon={props.icon} title={props.title} body="Coming soon." />
}

export function Label(props: ParentProps) {
  return <span class="g-label">{props.children}</span>
}

export function Kbd(props: ParentProps) {
  return <span class="g-kbd">{props.children}</span>
}

export function Menu(props: ParentProps<{ style?: JSX.CSSProperties }>) {
  return <div class="g-menu" role="menu" style={props.style}>{props.children}</div>
}

export function MenuItem(props: ButtonAttrs & { icon?: IconName; danger?: boolean }) {
  const [own, rest] = splitProps(props, ['icon', 'danger', 'children'])
  return (
    <button type="button" role="menuitem" class="g-menu-item" data-danger={own.danger ? '' : undefined} {...rest}>
      <Show when={own.icon}>{(name) => <Icon name={name()} size={13} />}</Show>
      {own.children}
    </button>
  )
}

export function MenuSeparator() {
  return <div class="g-menu-separator" />
}

export function Dialog(props: ParentProps<{ title: string; onClose(): void; footer?: JSX.Element; width?: number; class?: string }>) {
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      props.onClose()
    }
  }
  return (
    <Portal>
      <div class="g-overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()} onKeyDown={onKey}>
        <div class={props.class ? `g-dialog ${props.class}` : 'g-dialog'} role="dialog" aria-label={props.title} style={props.width ? { width: `${props.width}px` } : undefined}>
          <div class="g-dialog-header">
            {props.title}
            <span style={{ 'margin-left': 'auto' }}><IconButton icon="x" title="Close" onClick={() => props.onClose()} /></span>
          </div>
          <div class="g-dialog-body">{props.children}</div>
          <Show when={props.footer}><div class="g-dialog-footer">{props.footer}</div></Show>
        </div>
      </div>
    </Portal>
  )
}

export function Field(props: ParentProps<{ label: string; hint?: JSX.Element; error?: string | null }>) {
  return (
    <label class="g-field">
      <Label>{props.label}</Label>
      {props.children}
      <Show when={props.error}><span class="g-field-error">{props.error}</span></Show>
      <Show when={props.hint && !props.error}><span class="g-field-hint">{props.hint}</span></Show>
    </label>
  )
}

export function TextInput(props: JSX.InputHTMLAttributes<HTMLInputElement>) {
  // `autofocus` is ignored for elements inserted after load (dialogs, portals), so focus by hand.
  const focus = (el: HTMLInputElement) => props.autofocus && requestAnimationFrame(() => el.focus())
  return <input ref={focus} class="g-input" spellcheck={false} autocomplete="off" {...props} />
}

/**
 * A name typed in place, as in a file tree. It takes focus with the name's stem selected. Enter
 * commits, Escape cancels, and leaving commits unless there's nothing to commit. A commit that rejects
 * shows why under the box and keeps the text; leaving that same text cancels. `onCancel` hears whether
 * focus is leaving, so it can leave focus wherever it went.
 */
export function InlineInput(props: { label: string; value?: string; placeholder?: string; onCommit(value: string): void | Promise<void>; onCancel(leaving: boolean): void }) {
  const [error, setError] = createSignal<string | null>(null)
  let input!: HTMLInputElement
  let refused: string | null = null
  // Busy while a commit is out; closed once it lands or is cancelled, so a blur as the box goes doesn't commit again.
  let state: 'open' | 'busy' | 'closed' = 'open'
  onMount(() => {
    const dot = input.value.lastIndexOf('.')
    input.focus()
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length)
  })
  const cancel = (leaving: boolean) => {
    state = 'closed'
    props.onCancel(leaving)
  }
  const commit = async (leaving: boolean) => {
    const value = input.value
    if (state !== 'open') return
    if (!value || value === refused) return cancel(leaving)
    state = 'busy'
    try {
      await props.onCommit(value)
      state = 'closed'
    } catch (failure) {
      state = 'open'
      refused = value
      setError(messageOf(failure))
      if (!leaving) input.focus()
    }
  }
  return (
    <span class="g-inline-input">
      <input
        ref={input}
        class="g-input"
        aria-label={props.label}
        aria-invalid={error() ? 'true' : undefined}
        placeholder={props.placeholder}
        value={props.value ?? ''}
        spellcheck={false}
        autocomplete="off"
        onInput={() => {
          refused = null
          setError(null)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          if (event.key === 'Enter') void commit(false)
          else if (state === 'open') cancel(false)
        }}
        onBlur={() => void commit(true)}
      />
      <Show when={error()}><span class="g-inline-input-error" role="alert">{error()}</span></Show>
    </span>
  )
}

export function Spinner(props: { size?: number }) {
  return <Icon name="loader" size={props.size ?? 12} class="g-spinner" />
}

/** An item with `confirm` asks twice: selecting it arms it, reading `confirm`, and selecting it again within three seconds runs it. */
export type ContextMenuItem = { label: string; icon?: IconName; danger?: boolean; disabled?: boolean; title?: string; confirm?: string; onSelect(): void } | 'separator'

/**
 * A menu at a point, as from a right click or the menu key. It takes focus on its first item, the
 * arrow keys move between items, and Tab closes it. Closing it gives focus back to what had it, unless
 * focus moved on.
 */
export function ContextMenu(props: { x: number; y: number; items: ContextMenuItem[]; onClose(): void }) {
  let ref: HTMLDivElement | undefined
  const [armed, setArmed] = createSignal<ContextMenuItem | null>(null)
  let disarm: ReturnType<typeof setTimeout> | undefined
  const arm = (item: ContextMenuItem | null) => {
    clearTimeout(disarm)
    setArmed(() => item)
    if (item) disarm = setTimeout(() => setArmed(null), 3_000)
  }
  createEffect(on(() => props.items, () => arm(null), { defer: true }))
  const before = document.activeElement as HTMLElement | null
  const onDown = (event: MouseEvent) => {
    if (ref && !ref.contains(event.target as Node)) props.onClose()
  }
  const onKey = (event: KeyboardEvent) => event.key === 'Escape' && props.onClose()
  const items = () => [...(ref?.querySelectorAll<HTMLButtonElement>('.g-menu-item:not(:disabled)') ?? [])]
  const move = (event: KeyboardEvent) => {
    if (event.key === 'Tab') {
      event.preventDefault()
      return props.onClose()
    }
    const all = items()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[event.key]
    if (next === undefined || !all.length) return
    event.preventDefault()
    event.stopPropagation()
    all[(next + all.length) % all.length]!.focus()
  }
  onMount(() => {
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    if (ref) {
      const rect = ref.getBoundingClientRect()
      if (rect.right > window.innerWidth) ref.style.left = `${window.innerWidth - rect.width - 8}px`
      if (rect.bottom > window.innerHeight) ref.style.top = `${window.innerHeight - rect.height - 8}px`
    }
    items()[0]?.focus()
  })
  onCleanup(() => {
    clearTimeout(disarm)
    window.removeEventListener('mousedown', onDown, true)
    window.removeEventListener('keydown', onKey)
    const focused = document.activeElement
    if (!focused || focused === document.body || ref?.contains(focused)) before?.focus?.()
  })
  return (
    <Portal>
      <div ref={ref} class="g-context" style={{ left: `${props.x}px`, top: `${props.y}px` }} onKeyDown={move}>
        <Menu>
          <For each={props.items}>
            {(item) =>
              item === 'separator' ? <MenuSeparator /> : (
                <MenuItem
                  icon={item.icon}
                  danger={item.danger || armed() === item}
                  disabled={item.disabled}
                  title={item.title}
                  onClick={() => {
                    if (item.confirm && armed() !== item) return arm(item)
                    props.onClose()
                    item.onSelect()
                  }}
                >
                  {armed() === item ? item.confirm : item.label}
                </MenuItem>
              )}
          </For>
        </Menu>
      </div>
    </Portal>
  )
}

/** A toast's one action. Pressing it dismisses the toast. */
export type ToastAction = { label: string; run(): void }
export type Toast = { id: number; kind: 'info' | 'error'; message: string; action?: ToastAction }

export function ToastStack(props: { toasts: Toast[]; onDismiss(id: number): void }) {
  return (
    <Portal>
      <div class="g-toast-stack">
        <For each={props.toasts}>
          {(toast) => (
            <div class="g-toast" data-kind={toast.kind} role="status">
              <Icon name={toast.kind === 'error' ? 'alert' : 'check'} size={14} />
              <span style={{ flex: 1 }}>{toast.message}</span>
              <Show when={toast.action}>
                {(action) => (
                  <Button onClick={() => {
                    action().run()
                    props.onDismiss(toast.id)
                  }}>{action().label}</Button>
                )}
              </Show>
              <IconButton icon="x" title="Dismiss" size={12} onClick={() => props.onDismiss(toast.id)} />
            </div>
          )}
        </For>
      </div>
    </Portal>
  )
}

export function Tabs<T extends string>(props: { tabs: Array<{ id: T; label: string; title?: string }>; active: T; onChange(id: T): void; label?: string }) {
  return (
    <div class="g-tabs" role="tablist" aria-label={props.label}>
      <For each={props.tabs}>
        {(tab) => (
          <button
            type="button"
            role="tab"
            class="g-tab"
            title={tab.title}
            aria-selected={props.active === tab.id}
            data-active={props.active === tab.id ? '' : undefined}
            onClick={() => props.onChange(tab.id)}
          >
            {tab.label}
          </button>
        )}
      </For>
    </div>
  )
}

export type Tone = 'ok' | 'warn' | 'danger' | 'accent' | 'neutral' | 'muted'

export function Badge(props: ParentProps<{ tone?: Tone; title?: string }>) {
  return <span class="g-badge" data-tone={props.tone ?? 'neutral'} title={props.title}>{props.children}</span>
}

/** A status dot. `mixed` splits it red and amber, for failures alongside work still running. */
export function StatusDot(props: { tone: Tone; mixed?: boolean; title?: string }) {
  return <span class="g-status-dot" data-tone={props.tone} data-mixed={props.mixed ? '' : undefined} title={props.title} />
}

export function Avatar(props: { src: string; alt: string; size?: number }) {
  return <img class="g-avatar" src={props.src} alt={props.alt} width={props.size ?? 16} height={props.size ?? 16} />
}

/** A small labelled pill. With `onClick` it's a toggle button (`selected`); with `onRemove` it gets an × button. */
export function Chip(props: ParentProps<{ leading?: JSX.Element; title?: string; colour?: string | null; onRemove?(): void; removeLabel?: string; onClick?(): void; selected?: boolean; disabled?: boolean }>) {
  const style = () => (props.colour ? { '--chip-colour': props.colour } : undefined)
  const body = () => (
    <>
      {props.leading}
      <span class="g-chip-text">{props.children}</span>
      <Show when={props.onRemove}>
        <button type="button" class="g-chip-remove" aria-label={props.removeLabel ?? 'Remove'} title={props.removeLabel ?? 'Remove'} onClick={() => props.onRemove?.()}>
          <Icon name="x" size={10} stroke={2.4} />
        </button>
      </Show>
    </>
  )
  return (
    <Show
      when={props.onClick}
      fallback={<span class="g-chip" title={props.title} style={style()} data-coloured={props.colour ? '' : undefined}>{body()}</span>}
    >
      <button
        type="button"
        class="g-chip"
        title={props.title}
        style={style()}
        data-coloured={props.colour ? '' : undefined}
        aria-pressed={props.selected}
        data-selected={props.selected ? '' : undefined}
        disabled={props.disabled}
        onClick={() => props.onClick?.()}
      >
        {body()}
      </button>
    </Show>
  )
}

export type Fact = { label: string; value: JSX.Element; mono?: boolean; wide?: boolean }

/** Label and value pairs: a two-column grid of cards, or label-beside-value rows with `grouping="rows"`. */
export function Facts(props: { items: Fact[]; grouping?: 'rows' }) {
  return (
    <dl class="g-facts" data-grouping={props.grouping}>
      <For each={props.items}>
        {(item) => (
          <Show
            when={props.grouping === 'rows'}
            fallback={
              <div class="g-fact" data-wide={item.wide ? '' : undefined}>
                <dt class="g-label">{item.label}</dt>
                <dd data-mono={item.mono ? '' : undefined}>{item.value}</dd>
              </div>
            }
          >
            <dt>{item.label}</dt>
            <dd data-mono={item.mono ? '' : undefined}>{item.value}</dd>
          </Show>
        )}
      </For>
    </dl>
  )
}

/** A bar from 0 to 1 that turns amber from `warnAt` (0.7 unless given) and red above 0.9. */
export function Meter(props: { value: number; label: string; warnAt?: number }) {
  const value = () => Math.max(0, Math.min(1, props.value || 0))
  const level = () => (value() > 0.9 ? 'high' : value() >= (props.warnAt ?? 0.7) ? 'warn' : undefined)
  return (
    <span class="g-meter" role="meter" aria-label={props.label} aria-valuemin={0} aria-valuemax={1} aria-valuenow={value()} data-level={level()}>
      <span class="g-meter-fill" style={{ width: `${value() * 100}%` }} />
    </span>
  )
}

/** A titled section that folds closed. */
export function Fold(props: ParentProps<{ title: string; count?: number; leading?: JSX.Element; actions?: JSX.Element; defaultOpen?: boolean; onToggle?(open: boolean): void }>) {
  const [open, setOpenSignal] = createSignal(props.defaultOpen ?? true)
  const setOpen = (next: boolean) => {
    setOpenSignal(next)
    props.onToggle?.(next)
  }
  return (
    <section class="g-fold" data-open={open() ? '' : undefined} aria-label={props.title}>
      <div class="g-fold-head">
        <button type="button" class="g-fold-toggle" aria-expanded={open()} onClick={() => setOpen(!open())}>
          <Icon name={open() ? 'chevron-down' : 'chevron-right'} size={11} stroke={2.5} />
          <span class="g-label">{props.title}</span>
          <Show when={props.count != null}><span class="g-fold-count">{props.count}</span></Show>
          {props.leading}
        </button>
        <Show when={props.actions}><span class="g-fold-actions">{props.actions}</span></Show>
      </div>
      <Show when={open()}><div class="g-fold-body">{props.children}</div></Show>
    </section>
  )
}

export function Alert(props: ParentProps<{ tone?: 'warn' | 'danger'; title?: string; actions?: JSX.Element }>) {
  return (
    <div class="g-alert" data-tone={props.tone ?? 'danger'} role="alert">
      <Icon name="alert" size={13} />
      <div class="g-alert-body">
        <Show when={props.title}><div class="g-alert-title">{props.title}</div></Show>
        <div>{props.children}</div>
        <Show when={props.actions}><div class="g-alert-actions">{props.actions}</div></Show>
      </div>
    </div>
  )
}

/** A button that opens a filterable list; picking a row closes it. With `onRemove`, each row gets a remove button. */
export function Picker<T>(props: {
  label: string
  icon?: IconName
  placeholder: string
  emptyText: string
  results(query: string): T[]
  rowLabel(item: T): string
  leading?(item: T): JSX.Element
  onOpen?(): void
  onSelect(item: T): void
  onRemove?(item: T): void
  removeLabel?: string
}) {
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  let ref: HTMLDivElement | undefined
  const close = () => {
    setOpen(false)
    setQuery('')
  }
  const onDown = (event: MouseEvent) => {
    if (ref && !ref.contains(event.target as Node)) close()
  }
  onMount(() => window.addEventListener('mousedown', onDown, true))
  onCleanup(() => window.removeEventListener('mousedown', onDown, true))
  return (
    <div class="g-picker" ref={ref}>
      <Button variant="quiet" icon={props.icon ?? 'plus'} onClick={() => (open() ? close() : (setOpen(true), props.onOpen?.()))}>{props.label}</Button>
      <Show when={open()}>
        <div class="g-picker-pop" onKeyDown={(e) => e.key === 'Escape' && close()}>
          <TextInput autofocus placeholder={props.placeholder} aria-label={props.placeholder} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
          <div class="g-picker-list" role="listbox">
            <For each={props.results(query())} fallback={<div class="g-picker-empty">{props.emptyText}</div>}>
              {(item) => {
                const option = (
                  <button type="button" role="option" class="g-menu-item" onClick={() => { close(); props.onSelect(item) }}>
                    {props.leading?.(item)}
                    {props.rowLabel(item)}
                  </button>
                )
                return (
                  <Show when={props.onRemove} fallback={option}>
                    {(remove) => (
                      <div class="g-picker-row">
                        {option}
                        <IconButton icon="trash" size={12} title={props.removeLabel ?? 'Remove'} onClick={() => remove()(item)} />
                      </div>
                    )}
                  </Show>
                )
              }}
            </For>
          </div>
        </div>
      </Show>
    </div>
  )
}

const PANEL_WIDTHS_KEY = 'gouda.panels'
const PANEL_MIN = 160
/** How much of its row a panel always leaves to the rest, however wide it's dragged. */
const PANEL_ROOM = 320
const PANEL_KEY_STEP = 16

const storedPanelWidths = (): Record<string, number> => {
  try {
    return JSON.parse(localStorage.getItem(PANEL_WIDTHS_KEY) ?? '{}') as Record<string, number>
  } catch {
    return {}
  }
}

const showPanelWidth = (id: string, width: number | null) => {
  if (width == null) document.documentElement.style.removeProperty(`--panel-${id}`)
  else document.documentElement.style.setProperty(`--panel-${id}`, `${width}px`)
}

/**
 * A handle between a panel and its neighbour that drags the panel wider or narrower, steps it with the arrow keys,
 * and puts it back to its stylesheet width on a double-click. The panel sits before the handle, or after it with
 * `panel="after"`, and its stylesheet takes its width from `var(--panel-<id>, <default>)`. Widths are remembered.
 */
export function PanelResize(props: { id: string; label: string; panel?: 'before' | 'after'; min?: number }) {
  let handle!: HTMLDivElement
  const [width, setWidth] = createSignal<number | null>(storedPanelWidths()[props.id] ?? null)
  showPanelWidth(props.id, width())

  const after = () => props.panel === 'after'
  const panel = () => (after() ? handle.nextElementSibling : handle.previousElementSibling) as HTMLElement | null
  const clamp = (value: number) => {
    const min = props.min ?? PANEL_MIN
    const room = (handle.parentElement?.getBoundingClientRect().width ?? 0) - PANEL_ROOM
    return Math.round(Math.max(min, room > min ? Math.min(value, room) : value))
  }
  const keep = (next: number | null) => {
    const widths = storedPanelWidths()
    if (next == null) delete widths[props.id]
    else widths[props.id] = next
    try {
      localStorage.setItem(PANEL_WIDTHS_KEY, JSON.stringify(widths))
    } catch {}
    setWidth(next)
    showPanelWidth(props.id, next)
  }

  let stopDrag: (() => void) | undefined
  onCleanup(() => stopDrag?.())
  const startDrag = (event: MouseEvent) => {
    const shown = panel()
    if (!shown || event.button !== 0) return
    event.preventDefault()
    const from = event.clientX
    const start = shown.getBoundingClientRect().width
    const widthAt = (x: number) => clamp(start + (after() ? from - x : x - from))
    const move = (moved: MouseEvent) => showPanelWidth(props.id, widthAt(moved.clientX))
    const up = (released: MouseEvent) => {
      stopDrag?.()
      keep(widthAt(released.clientX))
    }
    stopDrag = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.documentElement.removeAttribute('data-panel-resizing')
      stopDrag = undefined
    }
    document.documentElement.setAttribute('data-panel-resizing', '')
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    const grow = after() ? 'ArrowLeft' : 'ArrowRight'
    const shrink = after() ? 'ArrowRight' : 'ArrowLeft'
    const by = event.key === grow ? PANEL_KEY_STEP : event.key === shrink ? -PANEL_KEY_STEP : 0
    const shown = panel()
    if (!by || !shown) return
    event.preventDefault()
    keep(clamp((width() ?? shown.getBoundingClientRect().width) + by))
  }

  return (
    <div
      ref={handle}
      class="g-panel-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-valuenow={width() ?? undefined}
      title="Drag to resize, double-click to reset"
      tabIndex={0}
      onMouseDown={startDrag}
      onKeyDown={onKeyDown}
      onDblClick={() => keep(null)}
    />
  )
}
