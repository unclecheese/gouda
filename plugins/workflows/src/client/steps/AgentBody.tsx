import { Show } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import { Button } from '@gouda/ui/kit.tsx'
import type { WorkflowStep } from '../../contract.ts'
import type { StepBodyProps } from './bodies.ts'
import { OutputBody } from './OutputBody.tsx'

/** The session a step's turns ran in: the one it recorded, else, while its first turn runs, the newest started for it. */
export function stepSession(sessions: readonly Session[], runId: string, step: WorkflowStep): Session | undefined {
  if (step.sessionId) return sessions.find((session) => session.id === step.sessionId)
  return sessions.findLast((session) => session.origin?.kind === 'workflow' && session.origin.runId === runId && session.origin.stepId === step.stepId)
}

/** Claude's session for the step, live, with the way to it in the Agent tool. Its output, when the host can't show sessions. */
export function AgentBody(props: StepBodyProps) {
  const session = () => (props.sessions ? stepSession(props.sessions.list(), props.run.id, props.step) : undefined)
  return (
    <Show when={props.sessions && session()} fallback={<OutputBody {...props} />}>
      <div class="workflows-agent">
        <div class="workflows-agent-head">
          <span class="workflows-agent-title">{session()!.title}</span>
          <Button icon="agent" onClick={() => props.sessions!.open(session()!)}>Open in Agent</Button>
        </div>
        {props.sessions!.view(session()!)}
      </div>
    </Show>
  )
}
