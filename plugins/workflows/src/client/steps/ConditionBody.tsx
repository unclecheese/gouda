import { For, Show } from 'solid-js'
import { Badge } from '@gouda/ui/kit.tsx'
import type { ConditionOperand, ConditionOperator, IfOutput } from '../../contract.ts'
import type { StepBodyProps } from './bodies.ts'

const OPERATOR_WORDS: Record<ConditionOperator, string> = {
  eq: 'equals', ne: 'does not equal', lt: 'is less than', lte: 'is at most', gt: 'is greater than', gte: 'is at least',
  contains: 'contains', in: 'is one of', missing: 'is missing', present: 'is present',
}

const operandText = (operand: ConditionOperand): string => {
  const value = operand.value === undefined ? 'missing' : JSON.stringify(operand.value)
  return operand.from ? `${operand.from} (${value})` : value
}

/** What an `if` compared, each comparison with what it read and whether it held, and the branch it took. */
export function ConditionBody(props: StepBodyProps) {
  const output = () => (props.step.status === 'done' ? (props.step.structured as IfOutput | null) : null)
  const stepName = (verdict: 'true' | 'otherwise') => {
    const target = props.run.def.steps.find((def) => def.id === props.step.stepId)?.branches?.[verdict]
    return props.run.def.steps.find((def) => def.id === target)?.name ?? target ?? verdict
  }
  return (
    <Show when={output()}>
      {(result) => (
        <div class="workflows-condition">
          <ul class="workflows-checks" aria-label="Comparisons">
            <For each={result().checks}>
              {(check) => (
                <li class="workflows-check">
                  <code>{operandText(check.left)}</code>
                  <span>{OPERATOR_WORDS[check.op]}</span>
                  <Show when={check.right}>{(right) => <code>{operandText(right())}</code>}</Show>
                  <Badge tone={check.matched ? 'ok' : 'muted'}>{check.matched ? 'Yes' : 'No'}</Badge>
                </li>
              )}
            </For>
          </ul>
          <p class="workflows-condition-outcome">
            {result().matched
              ? `True, so it took ${stepName('true')} and skipped ${stepName('otherwise')}.`
              : `Not true, so it took ${stepName('otherwise')} and skipped ${stepName('true')}.`}
          </p>
        </div>
      )}
    </Show>
  )
}
