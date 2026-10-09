import { createSignal, For, Index } from 'solid-js'
import { Button, Field, IconButton, Label, TextInput } from '@gouda/ui/kit.tsx'
import type { StepKindDescription, WorkflowDef, WorkflowOutput, WorkflowTrigger, WorkflowTriggerOn } from '../../contract.ts'
import { TRIGGER_EVENT_FIELDS, TRIGGER_EVENTS, TRIGGER_LABEL } from '../../triggers.ts'
import { BindingEditor, bindingOptions, NamedBindings } from './BindingEditor.tsx'
import { outputNameProblem, setOutputs, setTriggers } from './draft.ts'
import { CommitText, JsonText, type Edit } from './Inspector.tsx'

type Props = { def: WorkflowDef; describe(kind: string): StepKindDescription | undefined; edit: Edit }

/** A list moved one place up or down. */
function moved<T>(list: readonly T[], index: number, by: -1 | 1): T[] {
  const next = [...list]
  next.splice(index + by, 0, ...next.splice(index, 1))
  return next
}

/** The card head every listed item has: its title, Move up and down, and Remove. */
function CardHead(props: { title: string; noun: string; index: number; count: number; onMove(by: -1 | 1): void; onRemove(): void }) {
  return (
    <div class="workflow-inspector-card-head">
      <span class="workflow-inspector-card-title">{props.title}</span>
      <IconButton icon="chevron-up" title={`Move ${props.noun} up`} disabled={props.index === 0} onClick={() => props.onMove(-1)} />
      <IconButton icon="chevron-down" title={`Move ${props.noun} down`} disabled={props.index === props.count - 1} onClick={() => props.onMove(1)} />
      <IconButton icon="trash" title={`Remove ${props.noun}`} onClick={() => props.onRemove()} />
    </div>
  )
}

/** The values a run promises when it ends: each read from a step's result and checked against its schema. */
export function OutputsInspector(props: Props) {
  const outputs = () => props.def.outputs ?? []
  const write = (next: WorkflowOutput[], fold?: string) => props.edit(setOutputs(props.def, next), fold)
  const patch = (index: number, change: Partial<WorkflowOutput>, fold?: string) =>
    write(outputs().map((output, i) => {
      if (i !== index) return output
      const next = { ...output, ...change }
      if (next.required !== false) delete next.required
      return next
    }), fold)
  const add = () => {
    const taken = new Set(outputs().map((output) => output.name))
    let name = 'output'
    for (let n = 2; taken.has(name); n++) name = `output_${n}`
    const options = bindingOptions(props.def, props.describe, 'output')
    write([...outputs(), { name, schema: { type: 'object' }, from: { step: options.steps[0]?.id ?? '' } }])
  }
  return (
    <div class="workflow-inspector-body">
      <p class="workflow-inspector-note">What a run hands back when it ends, for a workflow that runs this one to read. Each is read from a step’s result.</p>
      <Index each={outputs()}>
        {(output, index) => (
          <section class="workflow-inspector-card" aria-label={`Output ${output().name}`}>
            <CardHead title={output().name} noun="output" index={index} count={outputs().length} onMove={(by) => write(moved(outputs(), index, by))} onRemove={() => write(outputs().filter((_, i) => i !== index))} />
            <CommitText label="Name" mono value={output().name} problem={(next) => outputNameProblem(props.def, output().name, next)} onCommit={(name) => patch(index, { name })} />
            <div class="g-field">
              <Label>From</Label>
              <BindingEditor
                label="From"
                binding={output().from}
                options={bindingOptions(props.def, props.describe, 'output')}
                fold={`output:${index}:from`}
                onChange={(from, fold) => patch(index, { from }, fold)}
              />
            </div>
            <div class="g-field">
              <Label>Schema *</Label>
              <JsonText label="Schema" schema value={output().schema} onChange={(schema) => patch(index, { schema: schema as object }, `output:${index}:schema`)} />
              <span class="g-field-hint">JSON Schema. A value that doesn’t match it fails the run, or is left out when it isn’t required.</span>
            </div>
            <label class="g-check">
              <input type="checkbox" checked={output().required !== false} onChange={(event) => patch(index, { required: event.currentTarget.checked })} />
              Required
            </label>
          </section>
        )}
      </Index>
      <div>
        <Button variant="quiet" icon="plus" onClick={add}>Add output</Button>
      </div>
    </div>
  )
}

/** Branch patterns, separated by commas, taken once they're finished. */
function BranchPatterns(props: { value: string[] | undefined; onChange(next: string[] | undefined): void }) {
  const [text, setText] = createSignal<string | null>(null)
  return (
    <Field label="Branches" hint="Patterns separated by commas, such as main or release/*. Empty for any branch.">
      <TextInput
        class="g-input workflow-inspector-mono"
        value={text() ?? props.value?.join(', ') ?? ''}
        onInput={(event) => setText(event.currentTarget.value)}
        onChange={(event) => {
          const patterns = event.currentTarget.value.split(',').map((part) => part.trim()).filter(Boolean)
          setText(null)
          props.onChange(patterns.length ? patterns : undefined)
        }}
      />
    </Field>
  )
}

/** What starts the workflow on its own: each trigger's event, the branches it fires on, and the inputs it fills from the event. */
export function TriggersInspector(props: Props) {
  const triggers = () => props.def.triggers ?? []
  const write = (next: WorkflowTrigger[], fold?: string) => props.edit(setTriggers(props.def, next), fold)
  const patch = (index: number, change: Partial<WorkflowTrigger>, fold?: string) =>
    write(triggers().map((trigger, i) => {
      if (i !== index) return trigger
      const next: WorkflowTrigger = { ...trigger, ...change }
      if (!next.id) delete next.id
      if (!next.branches) delete next.branches
      if (!next.with) delete next.with
      return next
    }), fold)
  const slots = () =>
    (props.def.inputs ?? []).map((input) => ({ name: input.name, required: input.required === true && input.default == null, hint: input.description }))
  return (
    <div class="workflow-inspector-body">
      <p class="workflow-inspector-note">What starts a run on its own. Nothing fires until the trigger is switched on for the project in the Workflows section.</p>
      <Index each={triggers()}>
        {(trigger, index) => (
          <section class="workflow-inspector-card" aria-label={`Trigger ${index + 1}`}>
            <CardHead title={TRIGGER_LABEL[trigger().on] ?? trigger().on} noun="trigger" index={index} count={triggers().length} onMove={(by) => write(moved(triggers(), index, by))} onRemove={() => write(triggers().filter((_, i) => i !== index))} />
            <Field label="Event">
              <select class="g-input" aria-label="Event" value={trigger().on} onChange={(event) => patch(index, { on: event.currentTarget.value as WorkflowTriggerOn })}>
                <For each={TRIGGER_EVENTS}>{(on) => <option value={on}>{TRIGGER_LABEL[on]}</option>}</For>
              </select>
            </Field>
            <BranchPatterns value={trigger().branches} onChange={(branches) => patch(index, { branches })} />
            <Field label="Id" hint="Optional. Keeps its switch with it when the file changes how it fires.">
              <TextInput class="g-input workflow-inspector-mono" value={trigger().id ?? ''} onInput={(event) => patch(index, { id: event.currentTarget.value }, `trigger:${index}:id`)} />
            </Field>
            <NamedBindings
              label="Inputs from the event"
              slots={slots()}
              bindings={trigger().with}
              options={bindingOptions(props.def, props.describe, 'trigger', undefined, TRIGGER_EVENT_FIELDS[trigger().on])}
              fold={`trigger:${index}:with`}
              unfilled="Uses its default."
              stray="The workflow has no input called this."
              onChange={(next, fold) => patch(index, { with: next }, fold)}
            />
          </section>
        )}
      </Index>
      <div>
        <Button variant="quiet" icon="plus" onClick={() => write([...triggers(), { on: 'pr-opened' }])}>Add trigger</Button>
      </div>
    </div>
  )
}
