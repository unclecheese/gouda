import { createSignal, For, onCleanup, Show } from 'solid-js'
import type { PlanLimit } from '@gouda/plugin-agents/contract/limits.ts'
import { useApp } from '../../state/app.tsx'
import { formatResetsIn } from '../UsageMeter.tsx'

const LABELS: Record<string, string> = {
  five_hour: '5-hour window',
  seven_day: 'Weekly · all models',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
  overage: 'Extra usage',
}
const ORDER = Object.keys(LABELS)
const rank = (window: string) => (ORDER.includes(window) ? ORDER.indexOf(window) : ORDER.length)

/** Within a day it reads as how long until the reset, further off as the day and time it resets. */
function resets(at: number, now: number): string {
  if (at - now < 24 * 3_600_000) return `in ${formatResetsIn(at - now)}`
  const when = new Date(at)
  return `${when.toLocaleDateString('en-NZ', { weekday: 'short' })} ${when.toLocaleTimeString('en-NZ', { hour: '2-digit', minute: '2-digit', hour12: false })}`
}

const toneOf = (limit: PlanLimit) => {
  const used = limit.utilization ?? 0
  if (used >= 100 || limit.status === 'rejected') return 'bad'
  return used >= 70 || limit.status === 'allowed_warning' ? 'warn' : undefined
}

/** Every plan usage window Claude reports, with how much is used and when it resets. Left out where plan limits don't apply. */
export function UsagePanel() {
  const app = useApp()
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 30_000)
  onCleanup(() => clearInterval(timer))
  const windows = () =>
    app.limits().limits.filter((limit) => limit.resetsAt == null || limit.resetsAt > now()).sort((a, b) => rank(a.window) - rank(b.window))
  return (
    <Show when={app.limits().available}>
      <section class="home-card home-panel" aria-label="Usage">
        <div class="home-panel-title"><span>Usage</span><span class="aside">all plan windows</span></div>
        <For each={windows()} fallback={<p class="home-panel-empty">Claude reports usage after its next reply.</p>}>
          {(limit) => (
            <div class="usage-row" data-tone={toneOf(limit)}>
              <div class="usage-row-head">
                <span>{LABELS[limit.window] ?? limit.window}</span>
                <span class="pct">{limit.utilization == null ? '—' : `${limit.utilization}%`}</span>
              </div>
              <div class="usage-track"><div style={{ width: `${Math.min(100, limit.utilization ?? 0)}%` }} /></div>
              <Show when={limit.resetsAt}>{(at) => <span class="usage-reset">↻ resets {resets(at(), now())}</span>}</Show>
            </div>
          )}
        </For>
      </section>
    </Show>
  )
}
