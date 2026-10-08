import { For, Show } from 'solid-js'
import { Badge } from '@gouda/ui/kit.tsx'
import type { WorkflowTriggerState } from '../contract.ts'
import { TRIGGER_LABEL } from '../triggers.ts'

/** A workflow's triggers, each with its switch for the project. One whose workflow can't run says why, and stays off. */
export function TriggerRows(props: { triggers: WorkflowTriggerState[]; disabled: boolean; onSwitch(trigger: WorkflowTriggerState, enabled: boolean): void }) {
  return (
    <For each={props.triggers}>
      {(trigger) => (
        <li class="workflows-trigger">
          <label class="g-check">
            <input
              type="checkbox"
              role="switch"
              checked={trigger.enabled}
              disabled={props.disabled}
              onChange={(e) => props.onSwitch(trigger, e.currentTarget.checked)}
            />
            {TRIGGER_LABEL[trigger.on] ?? trigger.on}
          </label>
          <Show when={trigger.branches.length}>
            <span class="workflows-trigger-branches">{`on ${trigger.branches.join(', ')}`}</span>
          </Show>
          <Show when={trigger.problem}>
            {(problem) => <span class="workflows-trigger-problem" title={problem()}><Badge tone="warn">Can't run</Badge></span>}
          </Show>
        </li>
      )}
    </For>
  )
}
