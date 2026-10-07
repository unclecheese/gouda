import { Show } from 'solid-js'
import { Facts, Fold } from '@gouda/ui/kit.tsx'
import { formatDuration } from '../run-display.ts'
import type { StepBodyProps } from './bodies.ts'

type CommandOutput = { exitCode?: number; stdout?: string; stderr?: string; truncated?: boolean }
type CommandResult = { durationMs?: number }

/** The streamed tail while the command runs; the exit code and the whole output once it's over. */
export function CommandBody(props: StepBodyProps) {
  const output = () => props.step.structured as CommandOutput | null
  const result = () => props.step.result as CommandResult | null
  const text = () => [output()?.stdout, output()?.stderr].filter(Boolean).join('\n')
  return (
    <div class="workflows-command">
      <Show when={output()}>
        {(done) => (
          <Facts
            grouping="rows"
            items={[
              { label: 'Exit code', value: String(done().exitCode ?? '—'), mono: true },
              { label: 'Took', value: formatDuration(result()?.durationMs ?? 0) },
              ...(done().truncated ? [{ label: 'Output', value: 'cut short' }] : []),
            ]}
          />
        )}
      </Show>
      <Show when={props.step.status === 'running' && props.tail}>
        <pre class="workflows-log" aria-label="Command output">{props.tail}</pre>
      </Show>
      <Show when={text()}>
        <Fold title="Output">
          <pre class="workflows-code" aria-label="Command output">{text()}</pre>
        </Fold>
      </Show>
    </div>
  )
}
