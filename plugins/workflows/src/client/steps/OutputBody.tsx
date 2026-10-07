import { Show } from 'solid-js'
import type { StepBodyProps } from './bodies.ts'

/** Whatever the step produced, as JSON. */
export function OutputBody(props: StepBodyProps) {
  const output = () => props.step.structured ?? props.step.result
  return (
    <Show when={output() != null}>
      <pre class="workflows-code">{typeof output() === 'string' ? (output() as string) : JSON.stringify(output(), null, 2)}</pre>
    </Show>
  )
}
