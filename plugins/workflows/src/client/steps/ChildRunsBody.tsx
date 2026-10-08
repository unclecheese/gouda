import { For, Show } from 'solid-js'
import { Button, Fold, StatusDot } from '@gouda/ui/kit.tsx'
import type { WorkflowChildRun } from '../../contract.ts'
import { formatUsage, isLiveRun, outputText, statusLabel, statusTone, usageDetail } from '../run-display.ts'
import type { StepBodyProps } from './bodies.ts'
import { WorktreeLink } from './WorktreeLink.tsx'

/** The runs a step started: how many have finished, and each one's status and result, with a way into it. */
export function ChildRunsBody(props: StepBodyProps) {
  const children = () => props.run.children.filter((child) => child.stepId === props.step.stepId)
  const finished = () => children().filter((child) => !isLiveRun(child)).length
  const outputs = (child: WorkflowChildRun) => Object.entries(child.outputs ?? {})
  return (
    <Show when={children().length} fallback={<p class="workflows-gate-outcome">No child runs yet.</p>}>
      <section class="workflows-children" aria-label="Child runs">
        <div class="workflows-children-head">{`Child runs · ${finished()} of ${children().length} finished`}</div>
        <ul class="workflows-rows">
          <For each={children()}>
            {(child) => (
              <li class="workflows-child">
                <div class="workflows-child-head">
                  <StatusDot tone={statusTone(child.status)} />
                  <span class="workflows-child-name">{child.key == null ? child.name : `${child.name} · ${child.key}`}</span>
                  <span class="workflows-status">{statusLabel(child.status)}</span>
                  <Show when={child.worktreeId !== props.run.worktreeId}>
                    <WorktreeLink worktreeId={child.worktreeId} name={props.worktreeName} open={props.openWorktree} />
                  </Show>
                  <Show when={formatUsage(child.usage)}>
                    {(usage) => <span class="workflows-child-usage" title={usageDetail(child.usage)}>{usage()}</span>}
                  </Show>
                  <Show when={props.openRun}>
                    {(open) => <Button variant="quiet" onClick={() => open()(child.worktreeId, child.runId)}>Open run</Button>}
                  </Show>
                </div>
                <Show when={child.error}><p class="workflows-child-error">{child.error}</p></Show>
                <Show when={child.result != null || outputs(child).length}>
                  <Fold title="Result" defaultOpen={false}>
                    <Show when={child.result}><pre class="workflows-code">{child.result}</pre></Show>
                    <For each={outputs(child)}>
                      {([name, value]) => (
                        <div class="workflows-output">
                          <span class="workflows-output-name">{name}</span>
                          <span class="workflows-output-value">{outputText(value)}</span>
                        </div>
                      )}
                    </For>
                  </Fold>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  )
}
