import { createSignal, For, onCleanup, Show } from 'solid-js'
import type { PlanLimit, PlanLimits } from '@gouda/plugin-agents/contract/limits.ts'

const WINDOWS: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: '7-day',
  seven_day_opus: '7-day Opus',
  seven_day_sonnet: '7-day Sonnet',
  overage: 'Extra usage',
}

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

/** Claude subscription usage: the plan usage Claude reports, hidden where plan limits don't apply. */
export function UsageMeter(props: { limits: PlanLimits }) {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 30_000)
  onCleanup(() => clearInterval(timer))

  const live = (l: PlanLimit) => l.resetsAt == null || l.resetsAt > now()
  const primary = () => {
    const limits = props.limits.limits
    const limit = limits.find((l) => l.window === 'five_hour') ?? limits[0]
    return limit && live(limit) ? limit : null
  }
  const percent = () => primary()?.utilization ?? null
  const resetsIn = () => {
    const at = primary()?.resetsAt
    return at == null ? null : formatResetsIn(at - now())
  }
  const title = () => {
    const lines = props.limits.limits.filter(live).map((l) => {
      const used = l.utilization == null ? STATUSES[l.status] : `${l.utilization}% used`
      return `${WINDOWS[l.window] ?? l.window}: ${used}${l.resetsAt == null ? '' : `, resets in ${formatResetsIn(l.resetsAt - now())}`}`
    })
    return lines.length ? lines.join('\n') : 'Claude plan usage shows up after the next reply.'
  }

  return (
    <Show when={props.limits.available}>
      <div class="g-pill usage" title={title()} data-status={primary() ? statusOf(primary()!) : 'allowed'}>
        <div class="g-pill-segment">
          <span class="muted">usage</span>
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
        </div>
      </div>
    </Show>
  )
}
