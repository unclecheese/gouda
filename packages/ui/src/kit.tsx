import { For, Show, splitProps, type JSX, type ParentProps } from 'solid-js'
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
  return <input class="g-input" spellcheck={false} autocomplete="off" {...props} />
}

export function Spinner(props: { size?: number }) {
  return <Icon name="loader" size={props.size ?? 12} class="g-spinner" />
}
