// How what Claude spent reads, the same wherever it shows: a workflow run, its steps and child runs, and a session.
import { Show } from 'solid-js'
import type { Session, Usage } from '@gouda/protocol/domain.ts'

/** The most some work may spend. A workflow's budget is one. */
export type UsageLimits = { maxCostUsd?: number; maxTurns?: number; maxInputTokens?: number; maxOutputTokens?: number }

export type ContextWindow = NonNullable<Session['contextWindow']>

/** "980", "12k", "1.3M". */
export function formatTokens(count: number): string {
  if (count < 1000) return String(count)
  if (count < 999_500) return `${Math.round(count / 1000)}k`
  return `${Number((count / 1_000_000).toFixed(1))}M`
}

/** "$0.42". */
export const formatCost = (amount: number): string => `$${amount.toFixed(2)}`

/** "$0.42 · 3 turns · 12k in, 3k out", with "of" each limit set, or nothing for work that never asked Claude. */
export function formatUsage(usage: Usage, limits: UsageLimits = {}): string {
  if (!usage.turns) return ''
  const of = (amount: string, limit: number | undefined, read: (limit: number) => string) => (limit == null ? amount : `${amount} of ${read(limit)}`)
  const turns = limits.maxTurns ?? usage.turns
  return [
    of(formatCost(usage.costUsd), limits.maxCostUsd, formatCost),
    `${of(String(usage.turns), limits.maxTurns, String)} ${turns === 1 ? 'turn' : 'turns'}`,
    `${of(formatTokens(usage.inputTokens), limits.maxInputTokens, formatTokens)} in, ${of(formatTokens(usage.outputTokens), limits.maxOutputTokens, formatTokens)} out`,
  ].join(' · ')
}

/** The usage line with the cache reads it leaves out, and how full the context is when that's known, for its tooltip. */
export function usageDetail(usage: Usage, limits?: UsageLimits, context?: ContextWindow): string {
  const parts = [formatUsage(usage, limits), `${formatTokens(usage.cacheReadTokens)} cache reads`]
  if (context) parts.push(`${formatTokens(context.used)} of ${formatTokens(context.size)} context`)
  return parts.join(' · ')
}

/** What some work spent, against its limits when there are some, with the detail in its tooltip. Nothing for work that never asked Claude. */
export function UsageLine(props: { usage: Usage | undefined; limits?: UsageLimits; context?: ContextWindow; class: string }) {
  return (
    <Show when={props.usage && formatUsage(props.usage, props.limits)}>
      {(line) => <span class={props.class} title={usageDetail(props.usage!, props.limits, props.context)}>{line()}</span>}
    </Show>
  )
}
