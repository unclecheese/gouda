import { Show, type JSX } from 'solid-js'

/** A list row: leading mark, name, muted meta, and actions that show on hover or selection. */
export function Row(props: {
  depth: number
  title?: string
  leading?: JSX.Element
  meta?: JSX.Element
  actions?: JSX.Element
  selected?: boolean
  onClick?(): void
  children: JSX.Element
}) {
  return (
    <div
      class="docker-row"
      data-depth={props.depth}
      data-selected={props.selected ? '' : undefined}
      role={props.onClick ? 'button' : undefined}
      tabIndex={props.onClick ? 0 : undefined}
      title={props.title}
      onClick={() => props.onClick?.()}
      onKeyDown={(e) => {
        if (props.onClick && (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault()
          props.onClick()
        }
      }}
    >
      {props.leading}
      <span class="docker-row-name">{props.children}</span>
      <span class="docker-row-meta">{props.meta}</span>
      <Show when={props.actions}><span class="docker-row-actions" onClick={(e) => e.stopPropagation()}>{props.actions}</span></Show>
    </div>
  )
}
