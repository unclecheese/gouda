import { For, Show } from 'solid-js'
import { Button, Fold, StatusDot } from '@gouda/ui/kit.tsx'
import { UsageLine } from '@gouda/ui/usage.tsx'
import { childProgress, statusLabel, statusTone, stepChildren } from '../run-display.ts'
import { OutputList } from '../run-parts.tsx'
import type { StepBodyProps } from './bodies.ts'
import { WorktreeLink } from './WorktreeLink.tsx'

/** The runs a step started: how many are done, and each one's status and result, with a way into it. */
export function ChildRunsBody(props: StepBodyProps) {
  const children = () => stepChildren(props.run, props.step.stepId)
  return (
    <Show when={children().length} fallback={<p class="workflows-gate-outcome">No child runs yet.</p>}>
      <section class="workflows-children" aria-label="Child runs">
        <div class="workflows-children-head">{`Child runs · ${childProgress(children())}`}</div>
        <ul class="workflows-rows">
          <For each={children()}>
            {(child) => (
              <li class="workflows-child">
                <div class="workflows-child-head">
                  <StatusDot tone={statusTone(child.status)} />
                  <span class="workflows-child-name" title={child.key ?? undefined}>{child.name}</span>
                  <span class="workflows-status">{statusLabel(child.status)}</span>
                  <Show when={child.worktreeId !== props.run.worktreeId}>
                    <WorktreeLink worktreeId={child.worktreeId} navigation={props.navigation} />
                  </Show>
                  <UsageLine class="workflows-child-usage" usage={child.usage} />
                  <Show when={props.navigation.openRun}>
                    {(open) => <Button variant="quiet" onClick={() => open()(child.worktreeId, child.runId)}>Open run</Button>}
                  </Show>
                </div>
                <Show when={child.error}><p class="workflows-child-error">{child.error}</p></Show>
                <Show when={child.result != null || Object.keys(child.outputs ?? {}).length}>
                  <Fold title="Result" defaultOpen={false}>
                    <Show when={child.result}><pre class="workflows-code">{child.result}</pre></Show>
                    <OutputList outputs={child.outputs ?? {}} />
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
