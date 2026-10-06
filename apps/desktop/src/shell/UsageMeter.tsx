import { For, Show } from 'solid-js'
import { Pill, PillSegment } from '@gouda/ui/kit.tsx'

export function UsageMeter(props: { percent: number | null; resetsIn?: string | null; title?: string }) {
  const filled = () => Math.round((props.percent ?? 0) / 10)
  return (
    <Pill title={props.title ?? 'Agent usage this window'}>
      <PillSegment>
        <span class="muted">usage</span>
        <span class="usage-segments">
          <For each={Array.from({ length: 10 }, (_, i) => i)}>{(i) => <span data-on={i < filled() ? '' : undefined} />}</For>
        </span>
        <span class="strong">{props.percent == null ? '—' : `${props.percent}%`}</span>
        <Show when={props.resetsIn}><span class="muted">↻ {props.resetsIn}</span></Show>
      </PillSegment>
    </Pill>
  )
}
