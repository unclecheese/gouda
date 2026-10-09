import { For, Show } from 'solid-js'
import { Button, Icon, Label } from '@gouda/ui/kit.tsx'
import type { StepKindDescription, WorkflowDef } from '../../contract.ts'
import { waitsOn, type Selection } from './edits.ts'
import { useProblems } from './problems.ts'

/** Says a row has problems, which its inspector shows on their fields. */
function ProblemMark(props: { messages: readonly string[] }) {
  return (
    <Show when={props.messages.length}>
      <span class="workflow-outline-row-problem" title={props.messages.join('\n')} aria-label={props.messages.length === 1 ? '1 problem' : `${props.messages.length} problems`}>
        <Icon name="alert" size={11} />
      </span>
    </Show>
  )
}

/** The workflow as a list: its settings, inputs, outputs and triggers, then its steps in order. Picking one selects it for the inspector. */
export function Outline(props: {
  def: WorkflowDef
  /** Which part the inspector shows. */
  shown: Selection['kind']
  selectedStep: string | null
  describe(kind: string): StepKindDescription | undefined
  onSelect(selection: Selection): void
  /** Opens Add step's menu below `anchor`, adding after the selected step. */
  onAdd(anchor: Element): void
}) {
  const problems = useProblems()
  const part = (kind: 'settings' | 'inputs' | 'outputs' | 'triggers', label: string, count?: () => number) => (
    <button type="button" role="option" class="workflow-outline-row" aria-selected={props.shown === kind} onClick={() => props.onSelect({ kind })}>
      <span class="workflow-outline-row-name">{label}</span>
      {count && <span class="workflow-outline-row-meta">{count()}</span>}
      {kind !== 'settings' && <ProblemMark messages={problems.item(kind.slice(0, -1) as 'input' | 'output' | 'trigger')} />}
    </button>
  )
  return (
    <nav class="workflow-outline-list" aria-label="Outline">
      <div role="listbox" aria-label="Workflow parts">
        {part('settings', 'Settings')}
        {part('inputs', 'Inputs', () => props.def.inputs?.length ?? 0)}
        {part('outputs', 'Outputs', () => props.def.outputs?.length ?? 0)}
        {part('triggers', 'Triggers', () => props.def.triggers?.length ?? 0)}
      </div>
      <div class="workflow-outline-steps-head">
        <Label>Steps</Label>
        <Button variant="quiet" icon="plus" onClick={(event) => props.onAdd(event.currentTarget)}>Add step</Button>
      </div>
      <div role="listbox" aria-label="Steps">
        <For each={props.def.steps}>
          {(step) => {
            const joins = () => waitsOn(props.def, step.id).length
            return (
              <button type="button" role="option" class="workflow-outline-row" aria-selected={props.selectedStep === step.id} onClick={() => props.onSelect({ kind: 'step', id: step.id })}>
                <span class="workflow-outline-row-name">{step.name || step.id}</span>
                <Show when={joins() > 1}><span class="workflow-outline-row-meta" title={`Waits on ${joins()} steps`}>⇐ {joins()}</span></Show>
                <ProblemMark messages={problems.anyOfStep(step.id)} />
                <span class="workflow-outline-row-kind">{props.describe(step.kind)?.label ?? step.kind}</span>
              </button>
            )
          }}
        </For>
      </div>
    </nav>
  )
}
