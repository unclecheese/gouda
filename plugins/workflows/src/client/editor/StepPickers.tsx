import { For, Index, Show } from 'solid-js'
import { Button, Field, IconButton, Label, TextInput } from '@gouda/ui/kit.tsx'
import type { LoadedWorkflow, StepKindDescription, WorkflowBinding, WorkflowBudget, WorkflowDef, WorkflowStepDef } from '../../contract.ts'
import { LAYER } from '../layers.ts'
import { BindingEditor, bindingOptions, NamedBindings, type BindingSlot } from './BindingEditor.tsx'
import { branchTargets } from './edits.ts'

type StepProps = {
  def: WorkflowDef
  step: WorkflowStepDef
  describe(kind: string): StepKindDescription | undefined
  /** Lays `patch` over the step, as one undo step folded by `fold`. */
  update(patch: Partial<WorkflowStepDef>, fold?: string): void
}

const stepName = (def: WorkflowDef, id: string) => def.steps.find((step) => step.id === id)?.name || id

/** A step a branch may go to, with the current one kept on offer, and called out, when it can't be. */
function TargetPick(props: { label: string; def: WorkflowDef; from: string; value: string | undefined; none?: string; onChange(target: string): void }) {
  const targets = () => branchTargets(props.def, props.from)
  const stray = () => props.value && !targets().includes(props.value)
  return (
    <select class="g-input" aria-label={props.label} value={props.value ?? ''} onChange={(event) => props.onChange(event.currentTarget.value)}>
      <Show when={props.none != null || !props.value}><option value="">{props.none ?? 'Pick a step…'}</option></Show>
      <Show when={stray()}><option value={props.value}>{`${stepName(props.def, props.value!)} (doesn’t wait on this step)`}</option></Show>
      <For each={targets()}>{(id) => <option value={id}>{stepName(props.def, id)}</option>}</For>
    </select>
  )
}

const NO_TARGETS = 'Only steps that wait on this one can be branched to. Add a step after it first.'

/** A decision's branches: each verdict the agent may give, and the step it takes. */
export function DecideBranches(props: StepProps) {
  const branches = () => props.step.branches ?? {}
  const verdicts = () => Object.keys(branches())
  const write = (entries: [string, string][]) => props.update({ branches: entries.length ? Object.fromEntries(entries) : undefined })
  const rename = (from: string, to: string) => {
    if (!to || to === from || Object.hasOwn(branches(), to)) return
    write(Object.entries(branches()).map(([verdict, target]) => [verdict === from ? to : verdict, target]))
  }
  const add = () => {
    let verdict = ['yes', 'no'].find((each) => !Object.hasOwn(branches(), each)) ?? ''
    for (let n = verdicts().length + 1; !verdict || Object.hasOwn(branches(), verdict); n++) verdict = `verdict_${n}`
    const used = new Set(Object.values(branches()))
    const targets = branchTargets(props.def, props.step.id)
    write([...Object.entries(branches()), [verdict, targets.find((id) => !used.has(id)) ?? targets[0]!]])
  }
  return (
    <div class="g-field">
      <Label>Branches</Label>
      <span class="g-field-hint">The verdict the agent gives picks the step that runs next. Steps on the other branches are skipped.</span>
      <div class="workflow-bindings" role="group" aria-label="Branches">
        <For each={verdicts()} fallback={<span class="workflow-inspector-none">None yet.</span>}>
          {(verdict) => (
            <div class="workflow-binding-row">
              <TextInput
                class="g-input workflow-inspector-mono"
                aria-label={`Verdict ${verdict}`}
                value={verdict}
                onChange={(event) => rename(verdict, event.currentTarget.value.trim())}
              />
              <TargetPick label={`Verdict ${verdict} goes to`} def={props.def} from={props.step.id} value={branches()[verdict]} onChange={(target) => write(Object.entries({ ...branches(), [verdict]: target }))} />
              <IconButton icon="trash" title={`Remove verdict ${verdict}`} onClick={() => write(Object.entries(branches()).filter(([each]) => each !== verdict))} />
            </div>
          )}
        </For>
      </div>
      <Show when={branchTargets(props.def, props.step.id).length} fallback={<span class="g-field-hint">{NO_TARGETS}</span>}>
        <div>
          <Button variant="quiet" icon="plus" onClick={add}>Add branch</Button>
        </div>
      </Show>
    </div>
  )
}

/** An If's two branches: the step it takes when its condition holds, and when it doesn't. */
export function IfBranches(props: StepProps) {
  const set = (verdict: 'true' | 'otherwise', target: string) => {
    const next = { ...props.step.branches }
    if (target) next[verdict] = target
    else delete next[verdict]
    props.update({ branches: Object.keys(next).length ? next : undefined })
  }
  return (
    <div class="g-field">
      <Label>Branches</Label>
      <div class="workflow-binding-row">
        <Field label="When it holds">
          <TargetPick label="When it holds" def={props.def} from={props.step.id} value={props.step.branches?.true} none="Nothing" onChange={(target) => set('true', target)} />
        </Field>
        <Field label="Otherwise">
          <TargetPick label="Otherwise" def={props.def} from={props.step.id} value={props.step.branches?.otherwise} none="Nothing" onChange={(target) => set('otherwise', target)} />
        </Field>
      </div>
      <Show when={!branchTargets(props.def, props.step.id).length}><span class="g-field-hint">{NO_TARGETS}</span></Show>
    </div>
  )
}

/** The workflow a step names: by id, or by file name, which finds the repo's before the personal one. */
export const findWorkflow = (workflows: readonly LoadedWorkflow[], ref: string | undefined): LoadedWorkflow | undefined =>
  ref ? (workflows.find((workflow) => workflow.id === ref) ?? workflows.find((workflow) => workflow.file === ref)) : undefined

/** How a step names a workflow: by file name, unless that would find another one first. */
const refOf = (workflows: readonly LoadedWorkflow[], workflow: LoadedWorkflow) => (findWorkflow(workflows, workflow.file) === workflow ? workflow.file : workflow.id)

/** Picks the workflow a Run a workflow or For each step runs, from those the worktree can run, but never the one being edited. */
export function ChildWorkflowField(props: { label: string; value: string | undefined; workflows: readonly LoadedWorkflow[]; self: string; onChange(ref: string): void }) {
  const choices = () => props.workflows.filter((workflow) => workflow.id !== props.self)
  const current = () => findWorkflow(props.workflows, props.value)
  return (
    <Field label={`${props.label} *`} hint={current() ? `${LAYER[current()!.layer].label} · ${current()!.file}` : undefined}>
      <select class="g-input" aria-label={props.label} value={current() ? refOf(props.workflows, current()!) : (props.value ?? '')} onChange={(event) => props.onChange(event.currentTarget.value)}>
        <Show when={!current()}>
          <option value={props.value ?? ''}>{props.value ? `${props.value} (not one this worktree can run)` : 'Pick a workflow…'}</option>
        </Show>
        <For each={choices()}>{(workflow) => <option value={refOf(props.workflows, workflow)}>{`${workflow.name} (${LAYER[workflow.layer].label})`}</option>}</For>
      </select>
    </Field>
  )
}

/** What a Run a workflow or For each step gives its child: the inputs it declares and, for For each, the list and its titles. */
export function ChildFields(props: StepProps & { workflows: readonly LoadedWorkflow[] }) {
  const forEach = () => props.step.kind === 'for-each'
  const place = () => (forEach() ? 'forEach' : 'step')
  const child = () => findWorkflow(props.workflows, props.step.workflow)
  const slots = (): BindingSlot[] =>
    (child()?.inputs ?? []).map((input) => ({
      name: input.name,
      required: input.required === true && input.default == null,
      hint: [input.description, input.default != null ? `Defaults to ${String(input.default)}.` : ''].filter(Boolean).join(' ') || undefined,
      type: input.schema?.type ?? 'string',
    }))
  return (
    <>
      <Show when={forEach()}>
        <div class="g-field">
          <Label>List *</Label>
          <span class="g-field-hint">An earlier step’s result to run the workflow once per item of.</span>
          <BindingEditor
            label="List"
            binding={props.step.items ?? { step: '' }}
            options={bindingOptions(props.def, props.describe, 'items', props.step.id)}
            fold="items"
            onChange={(items, each) => props.update({ items }, each)}
          />
        </div>
      </Show>
      <Show when={child() || props.step.with} fallback={<p class="workflow-inspector-note">Pick a workflow to give it its inputs.</p>}>
        <NamedBindings
          label={child() ? `Inputs ${child()!.name} gets` : 'Inputs'}
          slots={slots()}
          bindings={props.step.with as Record<string, WorkflowBinding> | undefined}
          options={bindingOptions(props.def, props.describe, place(), props.step.id)}
          fold="with"
          unfilled="Uses its default."
          stray={child() ? `${child()!.name} has no input called this.` : 'The workflow isn’t one this worktree can run.'}
          onChange={(next, each) => props.update({ with: next }, each)}
        />
      </Show>
      <Show when={!forEach()}>
        <NamedWorktree {...props} />
      </Show>
      <Show when={forEach()}>
        <NamedBindings
          label="Title names"
          slots={[]}
          bindings={props.step.titleWith}
          options={bindingOptions(props.def, props.describe, 'forEach', props.step.id)}
          fold="title-with"
          stray=""
          free
          onChange={(next, each) => props.update({ titleWith: next }, each)}
        />
      </Show>
    </>
  )
}

/**
 * The worktree a Run a workflow step's child runs in, or an agent step works in, when an earlier step names one, such
 * as a pull request's checkout or an issue's worktree.
 */
export function NamedWorktree(props: StepProps) {
  const options = () => bindingOptions(props.def, props.describe, 'worktree', props.step.id)
  // The nearest earlier step whose output names a worktree.
  const naming = () => options().steps.findLast((step) => {
    const kind = props.def.steps.find((each) => each.id === step.id)?.kind
    const schema = kind ? (props.describe(kind)?.output.schema as { properties?: Record<string, unknown> } | undefined) : undefined
    return schema?.properties?.worktreeId != null
  })
  return (
    <div class="g-field">
      <Label>Runs in</Label>
      <Show
        when={props.step.worktree}
        fallback={
          <>
            <span class="g-field-hint">The Worktree above, unless an earlier step names one, such as a Check out pull request or Open the issue’s worktree step.</span>
            <Button variant="quiet" icon="plus" disabled={!options().steps.length} onClick={() => props.update({ worktree: { step: naming()?.id ?? '', pointer: '/worktreeId' }, isolation: undefined })}>
              Run it in a worktree a step names
            </Button>
          </>
        }
      >
        {(worktree) => (
          <>
            <span class="g-field-hint">The id of the worktree to run it in, from an earlier step’s result.</span>
            <BindingEditor label="Runs in" binding={worktree()} options={options()} fold="worktree" onChange={(next, each) => props.update({ worktree: next }, each)} />
            <Button variant="quiet" icon="x" onClick={() => props.update({ worktree: undefined })}>Use the Worktree above</Button>
          </>
        )}
      </Show>
    </div>
  )
}

const BUDGET_FIELDS: { key: keyof WorkflowBudget; label: string; step?: number }[] = [
  { key: 'maxCostUsd', label: 'Max cost (USD)', step: 0.01 },
  { key: 'maxTurns', label: 'Max turns' },
  { key: 'maxInputTokens', label: 'Max input tokens' },
  { key: 'maxOutputTokens', label: 'Max output tokens' },
]

/** What Claude's turns may spend before they stop at a safety rail. Empty is no limit. */
export function BudgetFields(props: { budget: WorkflowBudget | undefined; hint: string; fold: string; error?: string | null; onChange(next: WorkflowBudget | undefined, fold: string): void }) {
  const set = (key: keyof WorkflowBudget, text: string) => {
    const value = Number(text)
    const next: WorkflowBudget = { ...props.budget }
    if (text.trim() === '' || !Number.isFinite(value)) delete next[key]
    else next[key] = value
    props.onChange(Object.keys(next).length ? next : undefined, `${props.fold}:${key}`)
  }
  return (
    <div class="g-field">
      <Label>Budget</Label>
      <span class="g-field-hint">{props.hint}</span>
      <div class="workflow-budget" role="group" aria-label="Budget">
        <Index each={BUDGET_FIELDS}>
          {(field) => (
            <Field label={field().label}>
              <TextInput type="number" min={0} step={field().step ?? 1} value={props.budget?.[field().key] ?? ''} onInput={(event) => set(field().key, event.currentTarget.value)} />
            </Field>
          )}
        </Index>
      </div>
      <Show when={props.error}><span class="g-field-error">{props.error}</span></Show>
    </div>
  )
}
