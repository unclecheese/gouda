import { createSignal, For, Index, Show, untrack, type JSX } from 'solid-js'
import { Button, Chip, Field, IconButton, Label, TextInput } from '@gouda/ui/kit.tsx'
import type { LoadedWorkflow, StepField, StepFieldOption, StepKindDescription, WorkflowDef, WorkflowInput, WorkflowInputSchema, WorkflowStepDef, WorkflowValue } from '../../contract.ts'
import { durationInWords } from '../../cadence.ts'
import { schemaOf } from '../../json-schema.ts'
import { POLICY_OPTIONS, readStepField } from '../../step-fields.ts'
import { bindingOptions, syncedText } from './BindingEditor.tsx'
import { ConditionBuilder } from './ConditionBuilder.tsx'
import {
  freeName,
  moved,
  moveStep,
  nameProblem,
  references,
  removeStep,
  renameInput,
  renameStep,
  setList,
  setSettings,
  setStepField,
  setWaitsOn,
  stepIdProblem,
  updateStep,
  waitCandidates,
  waitsOn,
} from './edits.ts'
import { joined, useProblems } from './problems.ts'
import { BudgetFields, ChildFields, ChildWorkflowField, DecideBranches, IfBranches, NamedWorktree } from './StepPickers.tsx'

/** A change to the definition, one undo step, folded with the last one of the same `fold`. */
export type Edit = (next: WorkflowDef, fold?: string) => void

const MINUTE = 60_000

const numberOrUndefined = (text: string): number | undefined => {
  const value = Number(text)
  return text.trim() === '' || !Number.isFinite(value) ? undefined : value
}

const minutes = (ms: number | undefined) => (ms == null ? '' : String(ms / MINUTE))
const fromMinutes = (text: string) => {
  const value = numberOrUndefined(text)
  return value == null ? undefined : Math.round(value * MINUTE)
}

/** A textarea that inserts a reference where the caret is, from chips that only offer what the step may read. */
function TemplateText(props: { label: string; value: string; references: string[]; placeholder?: string; rows?: number; onInput(text: string): void }) {
  let area!: HTMLTextAreaElement
  const insert = (token: string) => {
    const start = area.selectionStart ?? props.value.length
    const end = area.selectionEnd ?? start
    props.onInput(props.value.slice(0, start) + token + props.value.slice(end))
    queueMicrotask(() => {
      area.focus()
      area.setSelectionRange(start + token.length, start + token.length)
    })
  }
  return (
    <>
      <textarea
        ref={area}
        class="g-input workflow-inspector-text"
        aria-label={props.label}
        rows={props.rows ?? 5}
        placeholder={props.placeholder}
        value={props.value}
        onInput={(event) => props.onInput(event.currentTarget.value)}
      />
      <Show when={props.references.length}>
        <div class="workflow-inspector-chips" role="group" aria-label={`Insert into ${props.label}`}>
          <For each={props.references}>{(token) => <Chip title={`Insert ${token}`} onClick={() => insert(token)}>{token}</Chip>}</For>
        </div>
      </Show>
    </>
  )
}

/** JSON in a textarea. What doesn't parse stays on screen and out of the definition, and so does a schema that isn't an object. */
export function JsonText(props: { label: string; value: unknown; schema?: boolean; onChange(value: unknown): void }) {
  const read = (text: string): { value: unknown } | { problem: string } => {
    if (!text.trim()) return { value: undefined }
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      return { problem: 'This isn’t valid JSON yet, so the workflow keeps the last that was.' }
    }
    if (props.schema && (!value || typeof value !== 'object' || Array.isArray(value))) {
      return { problem: 'A schema is a JSON object, such as { "type": "object" }, so the workflow keeps the last that was.' }
    }
    return { value }
  }
  const valueOf = (text: string) => {
    const result = read(text)
    return 'value' in result ? result.value : undefined
  }
  const [text, setText] = syncedText(() => props.value, (value) => (value === undefined ? '' : JSON.stringify(value, null, 2)), valueOf)
  const problem = () => {
    const result = read(text())
    if ('problem' in result) return result.problem
    return props.schema && result.value !== undefined && !schemaOf(result.value as object) ? 'Gouda can’t check results against this schema.' : null
  }
  const onInput = (next: string) => {
    setText(next)
    const result = read(next)
    if ('value' in result) props.onChange(result.value)
  }
  return (
    <>
      <textarea class="g-input workflow-inspector-text" aria-label={props.label} rows={5} value={text()} onInput={(event) => onInput(event.currentTarget.value)} />
      <Show when={problem()}>{(message) => <span class="g-field-error">{message()}</span>}</Show>
    </>
  )
}

/** One field a kind describes, drawn by its type. */
function KindField(props: { field: StepField; value: unknown; references: string[]; error?: string | null; onChange(value: unknown): void }) {
  const field = props.field
  const text = () => (props.value == null ? '' : String(props.value))
  const templated = field.templates ?? field.type === 'prompt'
  // Decided once, so the control isn't drawn afresh, losing the caret, as its value changes.
  const json = field.id === 'schema' || untrack(() => props.value != null && typeof props.value === 'object')
  const control = (): JSX.Element => {
    if (json) return <JsonText label={field.label} value={props.value} schema={field.id === 'schema'} onChange={props.onChange} />
    switch (field.type) {
      case 'boolean':
        return (
          <label class="g-check">
            <input
              type="checkbox"
              checked={(props.value ?? field.default) === true}
              onChange={(event) => props.onChange(event.currentTarget.checked === (field.default === true) ? undefined : event.currentTarget.checked)}
            />
            {field.label}
          </label>
        )
      case 'number':
        return <TextInput type="number" aria-label={field.label} min={field.min} max={field.max} placeholder={field.placeholder} value={text()} onInput={(event) => props.onChange(numberOrUndefined(event.currentTarget.value))} />
      case 'select':
        if (!field.options?.length) break
        return (
          <select class="g-input" aria-label={field.label} value={text()} onChange={(event) => props.onChange(event.currentTarget.value)}>
            <Show when={!field.required || !text()}><option value="">{field.required ? 'Pick one…' : 'Default'}</option></Show>
            <For each={field.options}>{(option) => <option value={option.value} title={option.description}>{option.label}</option>}</For>
          </select>
        )
      case 'prompt':
      case 'textarea':
        return <TemplateText label={field.label} value={text()} references={templated ? props.references : []} placeholder={field.placeholder} onInput={props.onChange} />
    }
    return <TextInput aria-label={field.label} placeholder={field.placeholder} value={text()} onInput={(event) => props.onChange(event.currentTarget.value)} />
  }
  const below = () => (
    <Show when={props.error} fallback={<Show when={field.hint}><span class="g-field-hint">{field.hint}</span></Show>}>
      <span class="g-field-error">{props.error}</span>
    </Show>
  )
  return (
    <Show when={field.type !== 'boolean'} fallback={<div class="g-field">{control()}{below()}</div>}>
      <div class="g-field">
        <Label>{field.required ? `${field.label} *` : field.label}</Label>
        {control()}
        {below()}
      </div>
    </Show>
  )
}

/** What's wrong with the item or step being edited, beside the fields it's about. */
export function FieldProblems(props: { messages: readonly string[] }) {
  return (
    <Show when={props.messages.length}>
      <ul class="workflow-inspector-problems" aria-label="Problems here">
        <For each={props.messages}>{(message) => <li>{message}</li>}</For>
      </ul>
    </Show>
  )
}

/** The card head every listed item has: its title, Move up and down, and Remove. */
export function CardHead(props: { title: string; noun: string; index: number; count: number; onMove(by: -1 | 1): void; onRemove(): void }) {
  return (
    <div class="workflow-inspector-card-head">
      <span class="workflow-inspector-card-title">{props.title}</span>
      <IconButton icon="chevron-up" title={`Move ${props.noun} up`} disabled={props.index === 0} onClick={() => props.onMove(-1)} />
      <IconButton icon="chevron-down" title={`Move ${props.noun} down`} disabled={props.index === props.count - 1} onClick={() => props.onMove(1)} />
      <IconButton icon="trash" title={`Remove ${props.noun}`} onClick={() => props.onRemove()} />
    </div>
  )
}

/** A name or id that's only taken once it's finished, so a half-typed one never renames anything. */
export function CommitText(props: { label: string; value: string; problem(next: string): string | null; onCommit(next: string): void; mono?: boolean; error?: string | null }) {
  const [error, setError] = createSignal<string | null>(null)
  const commit = (input: HTMLInputElement) => {
    const next = input.value.trim()
    const problem = next === props.value ? null : props.problem(next)
    setError(problem)
    if (!problem && next !== props.value) props.onCommit(next)
  }
  return (
    <Field label={props.label} error={error() ?? props.error}>
      <TextInput
        class={props.mono ? 'g-input workflow-inspector-mono' : 'g-input'}
        value={props.value}
        onChange={(event) => commit(event.currentTarget)}
        onKeyDown={(event) => event.key === 'Enter' && commit(event.currentTarget)}
      />
    </Field>
  )
}

/** The workflow's own settings. */
export function SettingsInspector(props: { def: WorkflowDef; edit: Edit }) {
  const set = (patch: Parameters<typeof setSettings>[1], fold: string) => props.edit(setSettings(props.def, patch), fold)
  return (
    <div class="workflow-inspector-body">
      <Field label="Name">
        <TextInput value={props.def.name} onInput={(event) => set({ name: event.currentTarget.value }, 'settings:name')} />
      </Field>
      <Field label="Posture" hint="An autonomous run passes Wait for a person steps straight through.">
        <select class="g-input" value={props.def.posture ?? 'gated'} onChange={(event) => set({ posture: event.currentTarget.value as WorkflowDef['posture'] }, 'settings:posture')}>
          <option value="gated">Gated</option>
          <option value="autonomous">Autonomous</option>
        </select>
      </Field>
      <Field label="Max concurrency" hint="How many steps run at once, from 1 to 4.">
        <TextInput type="number" min={1} max={4} value={props.def.maxConcurrency ?? ''} onInput={(event) => set({ maxConcurrency: numberOrUndefined(event.currentTarget.value) }, 'settings:concurrency')} />
      </Field>
      <Field label="Wall time (minutes)" hint="The run stops once it has gone on this long. Empty for no limit.">
        <TextInput type="number" min={0} value={minutes(props.def.maxWallTimeMs)} onInput={(event) => set({ maxWallTimeMs: fromMinutes(event.currentTarget.value) }, 'settings:wall-time')} />
      </Field>
      <Field label="Max children" hint="How many child runs the whole tree may start.">
        <TextInput type="number" min={1} value={props.def.maxChildren ?? ''} onInput={(event) => set({ maxChildren: numberOrUndefined(event.currentTarget.value) }, 'settings:children')} />
      </Field>
      <BudgetFields
        budget={props.def.budget}
        hint="What every Claude turn in a run may spend together. Empty for no limit."
        fold="settings:budget"
        onChange={(budget, fold) => set({ budget }, fold)}
      />
    </div>
  )
}

type InputType = WorkflowInputSchema['type']

const INPUT_TYPES: { value: InputType; label: string }[] = [
  { value: 'string', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'boolean', label: 'True or false' },
]

const inputType = (input: WorkflowInput): InputType => input.schema?.type ?? 'string'

/** An input with only what's set, so clearing a field takes its key out of the file. */
function trimmed(input: WorkflowInput): WorkflowInput {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== '')) as WorkflowInput
}

/** The default an input's type takes from what was typed or picked. */
function typedDefault(input: WorkflowInput, raw: string): WorkflowValue | undefined {
  if (raw === '') return undefined
  const type = inputType(input)
  if (type === 'boolean') return raw === 'true'
  if (type === 'number') return numberOrUndefined(raw)
  return raw
}

/** The inputs a run asks for, each with its name, type, choices, default and whether it's required. */
export function InputsInspector(props: { def: WorkflowDef; edit: Edit }) {
  const problems = useProblems()
  const inputs = () => props.def.inputs ?? []
  const write = (next: WorkflowInput[], fold?: string) => props.edit(setList(props.def, 'inputs', next), fold)
  const patch = (index: number, change: Partial<WorkflowInput>, fold?: string) =>
    write(inputs().map((input, i) => (i === index ? trimmed({ ...input, ...change }) : input)), fold)
  const add = () => write([...inputs(), { name: freeName(inputs().map((input) => input.name), 'input') }])
  const setType = (index: number, input: WorkflowInput, type: InputType) =>
    patch(index, { schema: type === 'string' && !input.schema ? undefined : { type }, default: undefined })
  const setChoices = (index: number, input: WorkflowInput, raw: string) => {
    const type = inputType(input)
    const parts = raw.split(',').map((part) => part.trim()).filter(Boolean)
    const choices = type === 'number' ? parts.map(Number).filter(Number.isFinite) : parts
    const keeps = input.default != null && (choices as WorkflowValue[]).includes(input.default)
    patch(index, { schema: choices.length ? { type, enum: choices } : { type }, ...(keeps ? {} : { default: undefined }) })
  }

  return (
    <div class="workflow-inspector-body">
      <p class="workflow-inspector-note">What a run asks for when it starts. Prompts read them as {'${inputs.name}'}.</p>
      <Index each={inputs()}>
        {(input, index) => {
          const choices = () => input().schema?.enum
          const label = () => input().label ?? input().name
          return (
            <section class="workflow-inspector-card" aria-label={`Input ${input().name}`}>
              <CardHead title={label()} noun="input" index={index} count={inputs().length} onMove={(by) => write(moved(inputs(), index, by))} onRemove={() => write(inputs().filter((_, i) => i !== index))} />
              <FieldProblems messages={problems.item('input', index)} />
              <CommitText
                label="Name"
                mono
                value={input().name}
                problem={(next) => nameProblem(props.def, 'inputs', input().name, next)}
                onCommit={(next) => props.edit(renameInput(props.def, input().name, next))}
              />
              <Field label="Label">
                <TextInput value={input().label ?? ''} placeholder={input().name} onInput={(event) => patch(index, { label: event.currentTarget.value }, `input:${index}:label`)} />
              </Field>
              <Field label="Description">
                <TextInput value={input().description ?? ''} onInput={(event) => patch(index, { description: event.currentTarget.value }, `input:${index}:description`)} />
              </Field>
              <Field label="Type">
                <select class="g-input" value={inputType(input())} onChange={(event) => setType(index, input(), event.currentTarget.value as InputType)}>
                  <For each={INPUT_TYPES}>{(type) => <option value={type.value}>{type.label}</option>}</For>
                </select>
              </Field>
              <Show when={inputType(input()) !== 'boolean'}>
                <Field label="Choices" hint="Separated by commas. Empty for any value.">
                  <TextInput value={choices()?.join(', ') ?? ''} onChange={(event) => setChoices(index, input(), event.currentTarget.value)} />
                </Field>
              </Show>
              <Field label="Default">
                <Show
                  when={inputType(input()) === 'boolean' || choices()}
                  fallback={
                    <TextInput
                      type={inputType(input()) === 'number' ? 'number' : 'text'}
                      value={input().default == null ? '' : String(input().default)}
                      onInput={(event) => patch(index, { default: typedDefault(input(), event.currentTarget.value) }, `input:${index}:default`)}
                    />
                  }
                >
                  <select class="g-input" value={input().default == null ? '' : String(input().default)} onChange={(event) => patch(index, { default: typedDefault(input(), event.currentTarget.value) })}>
                    <option value="">None</option>
                    <For each={(choices() ?? [true, false]).map(String)}>{(choice) => <option value={choice}>{choice}</option>}</For>
                  </select>
                </Show>
              </Field>
              <label class="g-check">
                <input type="checkbox" checked={input().required === true} onChange={(event) => patch(index, { required: event.currentTarget.checked || undefined })} />
                Required
              </label>
              <Field label="Run from" hint="Offers the workflow when you right-click a pull request or an issue, with this input filled in.">
                <select class="g-input" value={input().for ?? ''} onChange={(event) => patch(index, { for: (event.currentTarget.value || undefined) as WorkflowInput['for'] })}>
                  <For each={INPUT_FOR_OPTIONS}>{(option) => <option value={option.value}>{option.label}</option>}</For>
                </select>
              </Field>
            </section>
          )
        }}
      </Index>
      <div>
        <Button variant="quiet" icon="plus" onClick={add}>Add input</Button>
      </div>
    </div>
  )
}

/** Kinds whose steps run another workflow, named in their `workflow` field. */
const CHILD_KINDS: ReadonlySet<string> = new Set(['workflow', 'for-each'])

/** Choices a built-in kind's select takes from Gouda rather than its description. */
const FIELD_OPTIONS: Record<string, readonly StepFieldOption[]> = { 'gate-policy.policy': POLICY_OPTIONS }

const INPUT_FOR_OPTIONS = [
  { value: '', label: 'Nowhere' },
  { value: 'pr', label: 'A pull request, taking its number' },
  { value: 'issue', label: 'An issue, taking its identifier' },
]

const INPUT_MODES: { value: NonNullable<WorkflowStepDef['inputs']>; label: string }[] = [
  { value: 'append', label: 'After the prompt' },
  { value: 'template', label: 'Where the prompt references them' },
  { value: 'none', label: 'Left out' },
]

/** One step: its name, id and what it waits on, its kind's own fields, and the common ones its kind takes. */
export function StepInspector(props: {
  def: WorkflowDef
  step: WorkflowStepDef
  describe(kind: string): StepKindDescription | undefined
  /** The workflows the worktree can run, which Run a workflow and For each steps pick from. */
  workflows: readonly LoadedWorkflow[]
  /** The id of the workflow being edited, which its own steps can't run. */
  self: string
  edit: Edit
  /** The step's id changed, or it's gone, so the selection follows. */
  onSelect(id: string | null): void
}) {
  const id = () => props.step.id
  const problems = useProblems()
  const at = (field: string) => joined(problems.step(id(), field))
  const described = () => props.describe(props.step.kind)
  const after = () => waitsOn(props.def, id())
  const name = (stepId: string) => props.def.steps.find((step) => step.id === stepId)?.name ?? stepId
  const index = () => props.def.steps.findIndex((step) => step.id === id())
  const fold = (field: string) => `step:${id()}:${field}`
  const update = (patch: Partial<WorkflowStepDef>, field?: string) => props.edit(updateStep(props.def, id(), patch), field && fold(field))
  const remove = () => {
    props.edit(removeStep(props.def, id()))
    props.onSelect(null)
  }
  const rename = (next: string) => {
    props.edit(renameStep(props.def, id(), next))
    props.onSelect(next)
  }
  const isolationField = () => described()?.fields.some((field) => field.id === 'isolation')
  const timeoutHint = () => {
    const fallback = described()?.defaultTimeoutMs
    return `The step stops once it has run this long. ${fallback ? `Defaults to ${durationInWords(fallback)}.` : 'Empty for no limit.'}`
  }
  const withOptions = (field: StepField): StepField => {
    const options = FIELD_OPTIONS[`${props.step.kind}.${field.id}`]
    return options ? { ...field, options: [...options] } : field
  }

  return (
    <div class="workflow-inspector-body">
      <div class="workflow-inspector-kind">
        <span class="workflow-inspector-kind-label">{described()?.label ?? props.step.kind}</span>
        <span class="workflow-inspector-kind-id">{props.step.kind}</span>
        <span class="workflow-inspector-kind-actions">
          <IconButton icon="chevron-up" title="Move step up" disabled={index() <= 0} onClick={() => props.edit(moveStep(props.def, id(), -1))} />
          <IconButton icon="chevron-down" title="Move step down" disabled={index() >= props.def.steps.length - 1} onClick={() => props.edit(moveStep(props.def, id(), 1))} />
          <IconButton icon="trash" title="Remove step" onClick={remove} />
        </span>
      </div>
      <Show when={described()} fallback={<p class="workflow-inspector-note">Nothing in this project provides this kind of step, so only its common fields can be edited here.</p>}>
        {(kind) => <p class="workflow-inspector-note">{kind().description}</p>}
      </Show>
      <FieldProblems messages={[...problems.step(id(), 'kind'), ...problems.step(id())]} />
      <Field label="Name" error={at('name')}>
        <TextInput value={props.step.name} onInput={(event) => update({ name: event.currentTarget.value }, 'name')} />
      </Field>
      <CommitText label="Id" mono value={id()} problem={(next) => stepIdProblem(props.def, id(), next)} error={at('id')} onCommit={rename} />
      <div class="g-field">
        <Label>Waits on</Label>
        <div class="workflow-inspector-chips" role="group" aria-label="Waits on">
          <For each={after()} fallback={<span class="workflow-inspector-none">Nothing. It starts with the run.</span>}>
            {(parent) => (
              <Chip title={parent} removeLabel={`Stop waiting on ${name(parent)}`} onRemove={() => props.edit(setWaitsOn(props.def, id(), after().filter((each) => each !== parent)))}>
                {name(parent)}
              </Chip>
            )}
          </For>
        </div>
        <Show when={waitCandidates(props.def, id()).length}>
          <select
            class="g-input"
            aria-label="Also wait on"
            value=""
            onChange={(event) => {
              const parent = event.currentTarget.value
              event.currentTarget.value = ''
              if (parent) props.edit(setWaitsOn(props.def, id(), [...after(), parent]))
            }}
          >
            <option value="">Also wait on…</option>
            <For each={waitCandidates(props.def, id())}>{(candidate) => <option value={candidate}>{name(candidate)}</option>}</For>
          </select>
        </Show>
        <Show when={at('after')}>{(message) => <span class="g-field-error">{message()}</span>}</Show>
      </div>
      <For each={described()?.fields ?? []}>
        {(field) => (
          <Show
            when={field.id === 'workflow' && CHILD_KINDS.has(props.step.kind)}
            fallback={
              <KindField
                field={withOptions(field)}
                value={readStepField(props.step, props.step.kind, field.id)}
                references={references(props.def, id(), props.describe)}
                error={at(field.id)}
                onChange={(value) => props.edit(setStepField(props.def, id(), field.id, value), fold(field.id))}
              />
            }
          >
            <ChildWorkflowField label={field.label} value={props.step.workflow} workflows={props.workflows} self={props.self} onChange={(workflow) => update({ workflow })} />
          </Show>
        )}
      </For>
      <Show when={props.step.kind === 'if'}>
        <div class="g-field">
          <Label>Condition</Label>
          <ConditionBuilder
            condition={props.step.condition}
            options={bindingOptions(props.def, props.describe, 'step', id())}
            fold={fold('condition')}
            onChange={(condition, each) => props.edit(updateStep(props.def, id(), { condition }), each)}
          />
        </div>
        <IfBranches def={props.def} step={props.step} describe={props.describe} update={update} />
      </Show>
      <Show when={props.step.kind === 'decide'}><DecideBranches def={props.def} step={props.step} describe={props.describe} update={update} /></Show>
      <Show when={CHILD_KINDS.has(props.step.kind)}><ChildFields def={props.def} step={props.step} describe={props.describe} update={update} workflows={props.workflows} /></Show>
      <Show when={described()?.runsAgent}>
        <Field label="Earlier results" hint="Where the outputs of the steps it waits on go." error={at('inputs')}>
          <select class="g-input" value={props.step.inputs ?? 'append'} onChange={(event) => update({ inputs: event.currentTarget.value === 'append' ? undefined : (event.currentTarget.value as WorkflowStepDef['inputs']) })}>
            <For each={INPUT_MODES}>{(mode) => <option value={mode.value}>{mode.label}</option>}</For>
          </select>
        </Field>
        <NamedWorktree def={props.def} step={props.step} describe={props.describe} update={update} />
        <FieldProblems messages={problems.step(id(), 'worktree')} />
      </Show>
      <Show when={described()?.isolates && !isolationField()}>
        <Field label="Worktree" error={at('isolation')}>
          <select class="g-input" value={props.step.isolation ?? ''} onChange={(event) => update({ isolation: (event.currentTarget.value || undefined) as WorkflowStepDef['isolation'] })}>
            <option value="">Default</option>
            <option value="shared">This worktree</option>
            <option value="worktree">A new worktree</option>
          </select>
        </Field>
      </Show>
      <Field label="Timeout (minutes)" hint={timeoutHint()} error={at('timeoutMs')}>
        <TextInput
          type="number"
          min={0}
          placeholder={minutes(described()?.defaultTimeoutMs)}
          value={minutes(props.step.timeoutMs)}
          onInput={(event) => update({ timeoutMs: fromMinutes(event.currentTarget.value) }, 'timeout')}
        />
      </Field>
      <Show when={described()?.runsAgent}>
        <BudgetFields
          budget={props.step.budget}
          hint="What this step’s Claude turns may spend on each attempt, beside the workflow’s budget. Empty for no limit."
          fold={fold('budget')}
          error={at('budget')}
          onChange={(budget, each) => props.edit(updateStep(props.def, id(), { budget }), each)}
        />
      </Show>
    </div>
  )
}
