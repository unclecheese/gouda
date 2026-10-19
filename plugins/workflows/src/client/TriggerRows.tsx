import { createResource, createSignal, For, Show } from 'solid-js'
import { Badge, Button, Fold } from '@gouda/ui/kit.tsx'
import { occurrenceInWords, weekdayTimeInWords } from '../cadence.ts'
import type { ScheduleOutcome, WorkflowScheduleHistory, WorkflowScheduleState, WorkflowTriggerState } from '../contract.ts'
import { TRIGGER_LABEL } from '../triggers.ts'
import { errorText } from './api.ts'

const OUTCOME: Record<ScheduleOutcome, string> = { claimed: 'starting', started: 'started', skipped: 'skipped', 'couldnt-run': 'couldn’t run' }

/**
 * When a schedule next runs and how its last slot went, the way its row says it after its cadence, or
 * that it won't run while the default branch doesn't have it.
 */
function standing(schedule: WorkflowScheduleState): string {
  if (!schedule.onDefaultBranch) return ` · Runs from ${schedule.defaultBranch}. Not there yet, so it won’t run`
  const parts = [
    ...(schedule.nextDueAt != null ? [`next ${weekdayTimeInWords(schedule.nextDueAt, schedule.timezone)}`] : []),
    ...(schedule.last ? [`last: ${OUTCOME[schedule.last.outcome]}`] : []),
  ]
  return parts.map((part) => ` · ${part}`).join('')
}

/** What a schedule's row can do beyond its switch. */
export type ScheduleActions = {
  runNow(trigger: WorkflowTriggerState): void
  history(trigger: WorkflowTriggerState): Promise<WorkflowScheduleHistory>
  openRun(worktreeId: string, runId: string): void
}

/**
 * A workflow's triggers, each with its switch for the project. One whose workflow can't run says why, and stays off.
 * A schedule says when it runs next and how it last went, and has Run now and a History fold, while the
 * default branch has it.
 */
export function TriggerRows(props: { triggers: WorkflowTriggerState[]; disabled: boolean; onSwitch(trigger: WorkflowTriggerState, enabled: boolean): void; schedules: ScheduleActions }) {
  // Each new listing of the triggers draws their rows afresh, so which folds are open is kept here.
  const [opened, setOpened] = createSignal(new Set<string>())
  const keyOf = (trigger: WorkflowTriggerState) => `${trigger.workflowId}#${trigger.triggerId}`
  const toggle = (trigger: WorkflowTriggerState, open: boolean) => {
    const next = new Set(opened())
    if (open) next.add(keyOf(trigger))
    else next.delete(keyOf(trigger))
    setOpened(next)
  }
  return (
    <For each={props.triggers}>
      {(trigger) => (
        <>
          <li class="workflows-trigger">
            <label class="g-check">
              <input
                type="checkbox"
                role="switch"
                checked={trigger.enabled}
                disabled={props.disabled}
                onChange={(e) => props.onSwitch(trigger, e.currentTarget.checked)}
              />
              {trigger.schedule ? `${trigger.schedule.cadence} (${trigger.schedule.timezone})` : TRIGGER_LABEL[trigger.on] ?? trigger.on}
            </label>
            <Show when={trigger.schedule && standing(trigger.schedule)}>
              {(words) => <span class="workflows-trigger-schedule">{words()}</span>}
            </Show>
            <Show when={trigger.runsFrom && !trigger.runsFrom.there && trigger.runsFrom}>
              {(from) => <span class="workflows-trigger-schedule">{` · Runs from ${from().branch}. Not there yet, so it won’t run`}</span>}
            </Show>
            <Show when={trigger.branches.length}>
              <span class="workflows-trigger-branches">{`on ${trigger.branches.join(', ')}`}</span>
            </Show>
            <Show when={trigger.problem}>
              {(problem) => <span class="workflows-trigger-problem" title={problem()}><Badge tone="warn">Can't run</Badge></span>}
            </Show>
            <Show when={trigger.schedule}>
              <span class="workflows-trigger-actions">
                <Button variant="quiet" icon="play" disabled={!trigger.schedule!.onDefaultBranch} onClick={() => props.schedules.runNow(trigger)}>Run now</Button>
              </span>
            </Show>
          </li>
          <Show when={trigger.schedule?.onDefaultBranch && trigger.schedule}>
            {(schedule) => (
              <li class="workflows-history">
                <Fold title="History" defaultOpen={opened().has(keyOf(trigger))} onToggle={(open) => toggle(trigger, open)}>
                  <ScheduleHistory trigger={trigger} timezone={schedule().timezone} schedules={props.schedules} />
                </Fold>
              </li>
            )}
          </Show>
        </>
      )}
    </For>
  )
}

/** A schedule's recent slots, newest first, each saying how it went, with a way to its run while the run is kept. */
function ScheduleHistory(props: { trigger: WorkflowTriggerState; timezone: string; schedules: ScheduleActions }) {
  const [history] = createResource(() => props.schedules.history(props.trigger))
  const when = (subject: string, at: number) =>
    subject.startsWith('manual:') ? `Run now · ${occurrenceInWords(at, props.timezone)}` : occurrenceInWords(Date.parse(subject), props.timezone)
  return (
    <Show when={!history.error} fallback={<p class="workflows-empty">{errorText(history.error)}</p>}>
      <Show when={history()} fallback={<p class="workflows-empty">Loading…</p>}>
        {(loaded) => (
          <Show when={loaded().slots.length} fallback={<p class="workflows-empty">It hasn’t run yet.</p>}>
            <ul class="workflows-slots" aria-label="Slots">
              <For each={loaded().slots}>
                {(slot) => (
                  <li class="workflows-slot">
                    <span class="workflows-slot-when">{when(slot.subject, slot.at)}</span>
                    <span class="workflows-slot-outcome">{OUTCOME[slot.outcome]}</span>
                    <Show when={slot.reason}>{(reason) => <span class="workflows-slot-reason">{reason()}</span>}</Show>
                    <Show when={slot.runId && slot.worktreeId ? { runId: slot.runId, worktreeId: slot.worktreeId } : null}>
                      {(link) => <Button variant="quiet" onClick={() => props.schedules.openRun(link().worktreeId, link().runId)}>Open run</Button>}
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        )}
      </Show>
    </Show>
  )
}
