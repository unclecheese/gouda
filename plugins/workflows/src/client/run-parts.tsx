// The pieces a run and its child runs both draw, so the tool and the step bodies read the same.
import { For, Show } from 'solid-js'
import type { Usage } from '@gouda/protocol/domain.ts'
import type { JsonValue, WorkflowBudget, WorkflowRunTrigger } from '../contract.ts'
import { formatUsage, outputText, usageDetail } from './run-display.ts'

/** What some work spent, against the budget when there is one, with the cache reads in its tooltip. Nothing for work that never asked Claude. */
export function UsageLine(props: { usage: Usage; budget?: WorkflowBudget; class: string }) {
  return (
    <Show when={formatUsage(props.usage, props.budget)}>
      {(usage) => <span class={props.class} title={usageDetail(props.usage, props.budget)}>{usage()}</span>}
    </Show>
  )
}

/** The event that started a run, such as "PR #8 opened". */
export function TriggerCause(props: { trigger: WorkflowRunTrigger | undefined }) {
  return <Show when={props.trigger}>{(trigger) => <span class="workflows-cause" title="Started by a trigger">{trigger().cause}</span>}</Show>
}

/** A run's named outputs, each over its value. */
export function OutputList(props: { outputs: Record<string, JsonValue>; label?: string }) {
  return (
    <ul class="workflows-rows workflows-outputs" aria-label={props.label}>
      <For each={Object.entries(props.outputs)}>
        {([name, value]) => (
          <li class="workflows-output">
            <span class="workflows-output-name">{name}</span>
            <span class="workflows-output-value">{outputText(value)}</span>
          </li>
        )}
      </For>
    </ul>
  )
}
