import { createEffect, createSignal, createUniqueId, For, Match, on, Show, Switch, type Accessor } from 'solid-js'
import { Button, IconButton, Label, TextInput } from '@gouda/ui/kit.tsx'
import { BINDING_PLACES, BINDING_SOURCES, type BindingPlace } from '../../binding-places.ts'
import type { BindingSource, JsonValue, StepKindDescription, WorkflowBinding, WorkflowDef } from '../../contract.ts'
import { bindableSteps, INPUT_NAME_RE } from './draft.ts'

/** What a binding may read where it sits: the sources its place allows, and what there is of each. */
export type BindingOptions = {
  sources: readonly BindingSource[]
  inputs: readonly string[]
  steps: readonly { id: string; name: string }[]
  /** What the trigger's event holds, offered as pointers into it. */
  event?: readonly { pointer: string; label: string }[]
}

/**
 * What a binding at `place` may read: the workflow's inputs and, from inside a step, the steps it waits
 * on that have structured output. An output may read any step with structured output.
 */
export function bindingOptions(
  def: WorkflowDef,
  describe: (kind: string) => StepKindDescription | undefined,
  place: BindingPlace,
  holder?: string,
  event?: BindingOptions['event'],
): BindingOptions {
  const sources = BINDING_PLACES[place]
  const name = (id: string) => def.steps.find((step) => step.id === id)?.name || id
  return {
    sources,
    inputs: (def.inputs ?? []).map((input) => input.name),
    steps: bindableSteps(def, describe, place === 'output' ? undefined : holder).map((id) => ({ id, name: name(id) })),
    event,
  }
}

const SOURCE_LABEL: Record<BindingSource, string> = {
  literal: 'A value',
  input: 'An input',
  step: 'A step’s result',
  item: 'The item',
  event: 'The event',
}

const CONVERSIONS: { value: string; label: string }[] = [
  { value: '', label: 'As it is' },
  { value: 'text', label: 'As text' },
  { value: 'json-text', label: 'As JSON text' },
]

/** A value as typed: JSON where it reads as JSON, else the text itself. */
export function readValue(text: string): JsonValue {
  try {
    return JSON.parse(text) as JsonValue
  } catch {
    return text
  }
}

/** A value as it's shown to edit: text as itself, unless it would read back as something else. */
export function showValue(value: JsonValue): string {
  if (typeof value !== 'string') return JSON.stringify(value)
  try {
    JSON.parse(value)
    return JSON.stringify(value)
  } catch {
    return value
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Text that edits a value, kept as typed while it reads as the value, and shown afresh when the value
 * moves on its own, as on undo.
 */
export function syncedText<T>(value: Accessor<T>, show: (value: T) => string, read: (text: string) => T | undefined) {
  const [text, setText] = createSignal(show(value()))
  createEffect(on(value, (next, previous) => !same(next, previous) && !same(next, read(text())) && setText(show(next)), { defer: true }))
  return [text, setText] as const
}

/** A literal, fallback or anything else JSON can hold, typed as JSON or as plain text. Empty is no value when `optional`. */
export function ValueText(props: { label: string; value: JsonValue | undefined; optional?: boolean; placeholder?: string; onChange(value: JsonValue | undefined): void }) {
  const read = (text: string) => (props.optional && text === '' ? undefined : readValue(text))
  const [text, setText] = syncedText(() => props.value, (value) => (value === undefined ? '' : showValue(value)), read)
  return (
    <TextInput
      class="g-input workflow-inspector-mono"
      aria-label={props.label}
      placeholder={props.placeholder}
      value={text()}
      onInput={(event) => {
        setText(event.currentTarget.value)
        props.onChange(read(event.currentTarget.value))
      }}
    />
  )
}

/** A binding that reads from `source`, from the first of what there is to read there. */
export function freshBinding(source: BindingSource, options: BindingOptions): WorkflowBinding {
  switch (source) {
    case 'literal':
      return { literal: '' }
    case 'input':
      return { input: options.inputs[0] ?? '' }
    case 'step':
      return { step: options.steps[0]?.id ?? '' }
    case 'item':
      return { item: '' }
    case 'event':
      return { event: options.event?.[0]?.pointer ?? '' }
  }
}

/** The binding most likely meant for a slot called `name`: an input or event field of that name, else the first step, else a value. */
export function suggestedBinding(options: BindingOptions, name?: string): WorkflowBinding {
  const allows = (source: BindingSource) => options.sources.includes(source)
  if (name && allows('input') && options.inputs.includes(name)) return { input: name }
  const field = options.event?.find((each) => each.pointer.split('/').at(-1) === name)
  if (allows('event') && field) return { event: field.pointer }
  if (allows('step') && options.steps.length) return freshBinding('step', options)
  return freshBinding(options.sources[0] ?? 'literal', options)
}

type Raw = Record<string, unknown>

/** One of a list of names to pick, with the current one kept on offer, and called out, when the list doesn't have it. */
function NamePick(props: { label: string; value: string; choices: readonly { id: string; name: string }[]; prompt: string; onChange(value: string): void }) {
  const known = () => props.choices.some((choice) => choice.id === props.value)
  return (
    <select class="g-input" aria-label={props.label} value={props.value} onChange={(event) => props.onChange(event.currentTarget.value)}>
      <Show when={!known()}>
        <option value={props.value}>{props.value ? `${props.value} (can’t be read here)` : props.prompt}</option>
      </Show>
      <For each={props.choices}>{(choice) => <option value={choice.id}>{choice.name}</option>}</For>
    </select>
  )
}

/**
 * A binding: where it reads, the pointer into that, the value to take when there's nothing there, and
 * whether to turn what it read into text. It only offers what `options` allows.
 */
export function BindingEditor(props: { label: string; binding: WorkflowBinding; options: BindingOptions; fold: string; onChange(next: WorkflowBinding, fold?: string): void }) {
  const raw = () => props.binding as Raw
  const source = () => BINDING_SOURCES.find((each) => Object.hasOwn(raw(), each))
  const offered = () => {
    const current = source()
    return current && !props.options.sources.includes(current) ? [...props.options.sources, current] : props.options.sources
  }
  const set = (patch: Raw, field: string) => {
    const next: Raw = { ...raw(), ...patch }
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete next[key]
    props.onChange(next as WorkflowBinding, `${props.fold}:${field}`)
  }
  const switchTo = (to: BindingSource) => {
    const { fallback, as } = props.binding
    props.onChange({ ...freshBinding(to, props.options), ...(fallback === undefined ? {} : { fallback }), ...(as ? { as } : {}) })
  }
  const listId = createUniqueId()
  const pointer = (key: 'pointer' | 'item' | 'event', placeholder: string) => (
    <TextInput
      class="g-input workflow-inspector-mono"
      aria-label={`${props.label} pointer`}
      placeholder={placeholder}
      list={key === 'event' ? listId : undefined}
      value={typeof raw()[key] === 'string' ? (raw()[key] as string) : ''}
      onInput={(event) => {
        const value = event.currentTarget.value
        if (key === 'pointer') set({ pointer: value || undefined }, 'pointer')
        else props.onChange({ ...raw(), [key]: value } as WorkflowBinding, `${props.fold}:pointer`)
      }}
    />
  )
  const eventField = () => props.options.event?.find((field) => field.pointer === raw().event)

  return (
    <div class="workflow-binding" role="group" aria-label={props.label}>
      <div class="workflow-binding-row">
        <select class="g-input workflow-binding-source" aria-label={`${props.label} reads`} value={source() ?? ''} onChange={(event) => switchTo(event.currentTarget.value as BindingSource)}>
          <Show when={!source()}><option value="">Nothing it can read</option></Show>
          <For each={offered()}>{(each) => <option value={each}>{SOURCE_LABEL[each]}</option>}</For>
        </select>
        <Switch>
          <Match when={source() === 'literal'}>
            <ValueText label={`${props.label} value`} value={raw().literal as JsonValue} placeholder="Text, or JSON" onChange={(value) => set({ literal: value }, 'literal')} />
          </Match>
          <Match when={source() === 'input'}>
            <NamePick
              label={`${props.label} input`}
              value={String(raw().input ?? '')}
              choices={props.options.inputs.map((name) => ({ id: name, name }))}
              prompt="Pick an input…"
              onChange={(value) => set({ input: value }, 'input')}
            />
          </Match>
          <Match when={source() === 'step'}>
            <NamePick label={`${props.label} step`} value={String(raw().step ?? '')} choices={props.options.steps} prompt="Pick a step…" onChange={(value) => set({ step: value }, 'step')} />
          </Match>
        </Switch>
      </div>
      <Switch>
        <Match when={source() === 'input' || source() === 'step'}>{pointer('pointer', 'Pointer, such as /field. Empty for all of it.')}</Match>
        <Match when={source() === 'item'}>{pointer('item', 'Pointer into the item, such as /id. Empty for all of it.')}</Match>
        <Match when={source() === 'event'}>
          {pointer('event', 'Pointer into the event, such as /pr/number')}
          <datalist id={listId}>
            <For each={props.options.event ?? []}>{(field) => <option value={field.pointer}>{field.label}</option>}</For>
          </datalist>
          <Show when={eventField()}>{(field) => <span class="g-field-hint">{field().label}</span>}</Show>
        </Match>
      </Switch>
      <Show when={source() && source() !== 'literal'}>
        <div class="workflow-binding-row">
          <ValueText label={`${props.label} fallback`} value={props.binding.fallback} optional placeholder="When it’s missing: nothing" onChange={(value) => set({ fallback: value }, 'fallback')} />
          <select class="g-input workflow-binding-as" aria-label={`${props.label} conversion`} value={props.binding.as ?? ''} onChange={(event) => set({ as: event.currentTarget.value || undefined }, 'as')}>
            <For each={CONVERSIONS}>{(conversion) => <option value={conversion.value}>{conversion.label}</option>}</For>
          </select>
        </div>
      </Show>
    </div>
  )
}

/** A name a binding fills, as a workflow's inputs declare it. */
export type BindingSlot = { name: string; required?: boolean; hint?: string }

/**
 * Bindings by name: one for each slot, which may be left unfilled, then any the slots don't name, which
 * can only be removed. With `free`, names are made up rather than declared, and added by name.
 */
export function NamedBindings(props: {
  label: string
  slots: readonly BindingSlot[]
  bindings: Record<string, WorkflowBinding> | undefined
  options: BindingOptions
  fold: string
  /** What an unfilled slot is, such as "Uses its default". */
  unfilled?: string
  /** Names that aren't slots, said of one that's bound anyway. */
  stray: string
  free?: boolean
  onChange(next: Record<string, WorkflowBinding> | undefined, fold?: string): void
}) {
  const bound = () => props.bindings ?? {}
  const names = () => [...props.slots.map((slot) => slot.name), ...Object.keys(bound()).filter((name) => !props.slots.some((slot) => slot.name === name))]
  const slot = (name: string) => props.slots.find((each) => each.name === name)
  const write = (next: Record<string, WorkflowBinding>, fold?: string) => props.onChange(Object.keys(next).length ? next : undefined, fold)
  const bind = (name: string, binding: WorkflowBinding, fold?: string) => write({ ...bound(), [name]: binding }, fold)
  const unbind = (name: string) => write(Object.fromEntries(Object.entries(bound()).filter(([key]) => key !== name)))
  const [adding, setAdding] = createSignal('')
  const addProblem = () => {
    const name = adding().trim()
    if (!name) return null
    if (!INPUT_NAME_RE.test(name)) return 'Use letters, numbers and underscores, starting with a letter.'
    return Object.hasOwn(bound(), name) ? `${name} is already bound.` : null
  }
  const add = () => {
    const name = adding().trim()
    if (!name || addProblem()) return
    bind(name, suggestedBinding(props.options, name))
    setAdding('')
  }

  return (
    <div class="g-field">
      <Label>{props.label}</Label>
      <div class="workflow-bindings" role="group" aria-label={props.label}>
        <For each={names()} fallback={<span class="workflow-inspector-none">{props.free ? 'None yet.' : 'It takes no inputs.'}</span>}>
          {(name) => {
            const binding = () => bound()[name]
            return (
              <div class="workflow-bindings-row">
                <div class="workflow-bindings-head">
                  <span class="workflow-bindings-name">{slot(name)?.required ? `${name} *` : name}</span>
                  <Show when={!slot(name) && !props.free}><span class="g-field-error">{props.stray}</span></Show>
                  <Show
                    when={binding()}
                    fallback={<Button variant="quiet" icon="plus" aria-label={`Fill ${name}`} onClick={() => bind(name, suggestedBinding(props.options, name))}>Fill</Button>}
                  >
                    <IconButton icon="x" title={`Leave ${name} unfilled`} onClick={() => unbind(name)} />
                  </Show>
                </div>
                <Show when={slot(name)?.hint}><span class="g-field-hint">{slot(name)!.hint}</span></Show>
                <Show
                  when={binding()}
                  fallback={<span class="workflow-inspector-none">{slot(name)?.required ? 'It needs a value.' : (props.unfilled ?? 'Not filled.')}</span>}
                >
                  {(each) => <BindingEditor label={name} binding={each()} options={props.options} fold={`${props.fold}:${name}`} onChange={(next, fold) => bind(name, next, fold)} />}
                </Show>
              </div>
            )
          }}
        </For>
        <Show when={props.free}>
          <div class="workflow-binding-row">
            <TextInput
              class="g-input workflow-inspector-mono"
              aria-label={`New name for ${props.label}`}
              placeholder="name"
              value={adding()}
              onInput={(event) => setAdding(event.currentTarget.value)}
              onKeyDown={(event) => event.key === 'Enter' && add()}
            />
            <Button variant="quiet" icon="plus" disabled={!adding().trim() || !!addProblem()} onClick={add}>Add</Button>
          </div>
          <Show when={addProblem()}>{(problem) => <span class="g-field-error">{problem()}</span>}</Show>
        </Show>
      </div>
    </div>
  )
}
