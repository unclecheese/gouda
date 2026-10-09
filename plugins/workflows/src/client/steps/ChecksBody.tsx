import { Show } from 'solid-js'
import { Facts, type Fact } from '@gouda/ui/kit.tsx'
import type { ChecksGateOutput } from '../../contract.ts'
import { formatDuration } from '../run-display.ts'
import type { StepBodyProps } from './bodies.ts'

const isChecksOutput = (value: unknown): value is ChecksGateOutput =>
  typeof (value as ChecksGateOutput | null)?.pass === 'boolean' && typeof (value as ChecksGateOutput).checks === 'object'

/** "3 running, 5 passed", with the failed ones once there are any. */
function counts(progress: { running: number; passed: number; failed: number }): string {
  const parts = [`${progress.running} running`, `${progress.passed} passed`]
  if (progress.failed) parts.push(`${progress.failed} failed`)
  return parts.join(', ')
}

function checkFacts(output: ChecksGateOutput): Fact[] {
  const named = (label: string, names: string[]): Fact[] => (names.length ? [{ label, value: names.join(', ') }] : [])
  return [
    ...(output.headSha ? [{ label: 'Head commit', value: output.headSha.slice(0, 7), mono: true }] : []),
    ...named('Passed', output.checks.passed),
    ...named('Failed', output.checks.failed),
    ...named('Still running', output.checks.pending),
  ]
}

/**
 * While the gate waits, how its checks stand and how long it has waited, counted up from when it
 * started waiting. Once it's over, the head commit it judged and the checks it saw.
 */
export function ChecksBody(props: StepBodyProps) {
  const progress = () => (props.progress?.type === 'checks' ? props.progress : undefined)
  const waited = () => {
    const since = props.step.waitingSince
    if (since != null) return formatDuration(props.now - since)
    const reported = progress()?.waitedMs
    return reported == null ? '' : formatDuration(reported)
  }
  const waitingLine = () => {
    const standing = progress()
    return [`Waiting for checks${standing ? `: ${counts(standing)}` : ''}`, waited()].filter(Boolean).join(' · ')
  }
  const output = () => (isChecksOutput(props.step.result) ? props.step.result : null)
  return (
    <div class="workflows-checks-gate">
      <Show when={props.step.status === 'running'}>
        <p class="workflows-checks-waiting">{waitingLine()}</p>
      </Show>
      <Show when={output()}>
        {(seen) => (
          <>
            <Show when={seen().pass}>
              <p class="workflows-gate-outcome">Every check passed.</p>
            </Show>
            <Facts grouping="rows" items={checkFacts(seen())} />
          </>
        )}
      </Show>
    </div>
  )
}
