import { createSignal, For, onCleanup, Show } from 'solid-js'
import type { PlanLimit, PlanLimits } from '@gouda/plugin-agents/contract/limits.ts'

const WINDOWS: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: '7-day',
  seven_day_opus: '7-day Opus',
  seven_day_sonnet: '7-day Sonnet',
  overage: 'Extra usage',
}

/** How the meter labels the window it shows. */
const SHORT: Record<string, string> = {
  five_hour: '5h',
  seven_day: 'week',
  seven_day_opus: 'opus week',
  seven_day_sonnet: 'sonnet week',
  overage: 'extra',
}

/** The order clicking steps through windows in. Ones Gouda doesn't know come last, as Claude reports them. */
const ORDER = Object.keys(SHORT)
const rank = (window: string) => (ORDER.includes(window) ? ORDER.indexOf(window) : ORDER.length)

const STATUSES: Record<PlanLimit['status'], string> = {
  allowed: 'ok',
  allowed_warning: 'near limit',
  rejected: 'limit reached',
}

/** How near its limit a window is: a full window is at it, whatever status Claude last gave. */
const statusOf = (l: PlanLimit): PlanLimit['status'] => ((l.utilization ?? 0) >= 100 ? 'rejected' : l.status)

export function formatResetsIn(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '<1m'
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`
}

const named = (l: PlanLimit) => WINDOWS[l.window] ?? l.window

/**
 * Claude subscription usage: the plan usage Claude reports, one window at a time, hidden where plan limits don't
 * apply. Clicking it shows the next window. While the chosen window isn't reported it shows the 5-hour one.
 */
export function UsageMeter(props: { limits: PlanLimits; window: string | null; onWindow(window: string): void }) {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 30_000)
  onCleanup(() => clearInterval(timer))

  const live = (l: PlanLimit) => l.resetsAt == null || l.resetsAt > now()
  const windows = () => [...props.limits.limits].sort((a, b) => rank(a.window) - rank(b.window))
  const shown = () => {
    const all = windows()
    return all.find((l) => l.window === props.window) ?? all.find((l) => l.window === 'five_hour') ?? all[0] ?? null
  }
  const primary = () => {
    const limit = shown()
    return limit && live(limit) ? limit : null
  }
  /** The other windows near or at their limits, so one that's hidden still gets noticed. */
  const straining = () => windows().filter((l) => l !== shown() && live(l) && statusOf(l) !== 'allowed')
  const next = () => {
    const all = windows()
    const at = all.indexOf(shown()!)
    return all[(at + 1) % all.length]
  }
  const percent = () => primary()?.utilization ?? null
  const resetsIn = () => {
    const at = primary()?.resetsAt
    return at == null ? null : formatResetsIn(at - now())
  }
  const title = () => {
    const lines = props.limits.limits.filter(live).map((l) => {
      const used = l.utilization == null ? STATUSES[l.status] : `${l.utilization}% used`
      return `${named(l)}: ${used}${l.resetsAt == null ? '' : `, resets in ${formatResetsIn(l.resetsAt - now())}`}`
    })
    return lines.length ? lines.join('\n') : 'Claude plan usage shows up after the next reply.'
  }

  return (
    <Show when={props.limits.available}>
      <button
        type="button"
        class="g-pill usage"
        title={title()}
        data-status={primary() ? statusOf(primary()!) : 'allowed'}
        onClick={() => {
          const window = next()?.window
          if (window) props.onWindow(window)
        }}
      >
        <div class="g-pill-segment">
          <span class="muted usage-window">{shown() ? (SHORT[shown()!.window] ?? shown()!.window) : 'usage'}</span>
          <Show
            when={percent() == null && primary()}
            fallback={
              <>
                <span class="usage-segments">
                  <For each={Array.from({ length: 10 }, (_, i) => i)}>{(i) => <span data-on={i < Math.round((percent() ?? 0) / 10) ? '' : undefined} />}</For>
                </span>
                <span class="strong">{percent() == null ? '—' : `${percent()}%`}</span>
              </>
            }
          >
            {(limit) => <span class="strong">{STATUSES[limit().status]}</span>}
          </Show>
          <Show when={resetsIn()}>{(text) => <span class="muted">↻ {text()}</span>}</Show>
          <Show when={straining().length}>
            <span
              class="usage-hidden"
              data-status={straining().some((l) => statusOf(l) === 'rejected') ? 'rejected' : 'allowed_warning'}
              title={straining().map((l) => `${named(l)}: ${STATUSES[statusOf(l)]}`).join('\n')}
            />
          </Show>
        </div>
      </button>
    </Show>
  )
}
