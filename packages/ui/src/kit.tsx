import { createSignal, For, onCleanup, onMount, Show, splitProps, type JSX, type ParentProps } from 'solid-js'
import { Portal } from 'solid-js/web'
import type { SessionState } from '@gouda/protocol/domain.ts'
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

export type SegmentOption<T extends string> = { value: T; label: JSX.Element }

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

export function Dialog(props: ParentProps<{ title: string; onClose(): void; footer?: JSX.Element; width?: number }>) {
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      props.onClose()
    }
  }
  return (
    <Portal>
      <div class="g-overlay" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()} onKeyDown={onKey}>
        <div class="g-dialog" role="dialog" aria-label={props.title} style={props.width ? { width: `${props.width}px` } : undefined}>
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

export function Spinner(props: { size?: number }) {
  return <Icon name="loader" size={props.size ?? 12} class="g-spinner" />
}

export type ContextMenuItem = { label: string; icon?: IconName; danger?: boolean; disabled?: boolean; onSelect(): void } | 'separator'

export function ContextMenu(props: { x: number; y: number; items: ContextMenuItem[]; onClose(): void }) {
  let ref: HTMLDivElement | undefined
  const onDown = (event: MouseEvent) => {
    if (ref && !ref.contains(event.target as Node)) props.onClose()
  }
  const onKey = (event: KeyboardEvent) => event.key === 'Escape' && props.onClose()
  onMount(() => {
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey)
    if (ref) {
      const rect = ref.getBoundingClientRect()
      if (rect.right > window.innerWidth) ref.style.left = `${window.innerWidth - rect.width - 8}px`
      if (rect.bottom > window.innerHeight) ref.style.top = `${window.innerHeight - rect.height - 8}px`
    }
  })
  onCleanup(() => {
    window.removeEventListener('mousedown', onDown, true)
    window.removeEventListener('keydown', onKey)
  })
  return (
    <Portal>
      <div ref={ref} class="g-context" style={{ left: `${props.x}px`, top: `${props.y}px` }}>
        <Menu>
          <For each={props.items}>
            {(item) =>
              item === 'separator' ? <MenuSeparator /> : (
                <MenuItem icon={item.icon} danger={item.danger} disabled={item.disabled} onClick={() => { props.onClose(); item.onSelect() }}>
                  {item.label}
                </MenuItem>
              )}
          </For>
        </Menu>
      </div>
    </Portal>
  )
}

export type Toast = { id: number; kind: 'info' | 'error'; message: string }

export function ToastStack(props: { toasts: Toast[]; onDismiss(id: number): void }) {
  return (
    <Portal>
      <div class="g-toast-stack">
        <For each={props.toasts}>
          {(toast) => (
            <div class="g-toast" data-kind={toast.kind} role="status">
              <Icon name={toast.kind === 'error' ? 'alert' : 'check'} size={14} />
              <span style={{ flex: 1 }}>{toast.message}</span>
              <IconButton icon="x" title="Dismiss" size={12} onClick={() => props.onDismiss(toast.id)} />
            </div>
          )}
        </For>
      </div>
    </Portal>
  )
}

export function Tabs<T extends string>(props: { tabs: Array<{ id: T; label: string }>; active: T; onChange(id: T): void; label?: string }) {
  return (
    <div class="g-tabs" role="tablist" aria-label={props.label}>
      <For each={props.tabs}>
        {(tab) => (
          <button
            type="button"
            role="tab"
            class="g-tab"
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

export type Tone = 'ok' | 'warn' | 'danger' | 'muted'

export function StatusDot(props: { tone: Tone; title?: string }) {
  return <span class="g-status-dot" data-tone={props.tone} title={props.title} />
}

export function Alert(props: ParentProps<{ tone?: 'danger' | 'warn'; action?: JSX.Element }>) {
  return (
    <div class="g-alert" data-tone={props.tone ?? 'danger'} role="alert">
      <Icon name="alert" size={13} />
      <span class="g-alert-body">{props.children}</span>
      {props.action}
    </div>
  )
}

export function Badge(props: ParentProps<{ tone?: 'ok' | 'warn' | 'danger' | 'neutral'; title?: string }>) {
  return <span class="g-badge" data-tone={props.tone ?? 'neutral'} title={props.title}>{props.children}</span>
}

export type Fact = { label: string; value: JSX.Element; mono?: boolean }

export function Facts(props: { items: Fact[] }) {
  return (
    <dl class="g-facts">
      <For each={props.items}>
        {(fact) => (
          <>
            <dt>{fact.label}</dt>
            <dd data-mono={fact.mono ? '' : undefined}>{fact.value}</dd>
          </>
        )}
      </For>
    </dl>
  )
}

export function Chip(props: ButtonAttrs & { selected?: boolean; leading?: JSX.Element }) {
  const [own, rest] = splitProps(props, ['selected', 'leading', 'children'])
  return (
    <button type="button" class="g-chip" aria-pressed={own.selected} data-selected={own.selected ? '' : undefined} {...rest}>
      {own.leading}
      {own.children}
    </button>
  )
}

/** A 0–1 fill that warns past 70% and turns red past 90%. */
export function Meter(props: { value: number; label: string }) {
  const value = () => Math.max(0, Math.min(1, props.value || 0))
  return (
    <span class="g-meter" role="meter" aria-label={props.label} aria-valuemin={0} aria-valuemax={1} aria-valuenow={value()} data-level={value() > 0.9 ? 'high' : value() > 0.7 ? 'warn' : undefined}>
      <span class="g-meter-fill" style={{ width: `${value() * 100}%` }} />
    </span>
  )
}
