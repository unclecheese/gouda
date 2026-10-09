// The pieces a run and its child runs both draw, so the tool and the step bodies read the same.
import { For, Show } from 'solid-js'
import type { JsonValue, WorkflowRunTrigger } from '../contract.ts'
import { outputText } from './run-display.ts'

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
