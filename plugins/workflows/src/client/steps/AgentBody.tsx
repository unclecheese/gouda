import { Show } from 'solid-js'
import { Button } from '@gouda/ui/kit.tsx'
import { stepSession } from '../run-display.ts'
import type { StepBodyProps } from './bodies.ts'
import { OutputBody } from './OutputBody.tsx'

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
