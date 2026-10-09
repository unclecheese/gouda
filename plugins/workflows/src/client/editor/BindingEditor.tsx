import { createEffect, createSignal, createUniqueId, For, Match, on, Show, Switch, untrack, type Accessor } from 'solid-js'
import { isTable, same } from '@gouda/core/values.ts'
import { Button, IconButton, Label, TextInput } from '@gouda/ui/kit.tsx'
import { BINDING_PLACES, BINDING_SOURCES, type BindingPlace } from '../../binding-places.ts'
import type { BindingSource, JsonValue, StepKindDescription, WorkflowBinding, WorkflowDef } from '../../contract.ts'
import { typeAt, type ValueType } from '../../json-schema.ts'
import { bindableSteps, INPUT_NAME_RE } from './edits.ts'

/** What a binding may read where it sits: the sources its place allows, and what there is of each. */
export type BindingOptions = {
  sources: readonly BindingSource[]
  inputs: readonly string[]
  steps: readonly { id: string; name: string }[]
  /** What the trigger's event holds, offered as pointers into it. */
  event?: readonly { pointer: string; label: string }[]
  /** Each input's type. */
  inputTypes?: Readonly<Record<string, ValueType>>
  /** The output schema of each step it may read, where the step has one. */
  schemas?: Readonly<Record<string, object | undefined>>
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
  const stepOf = (id: string) => def.steps.find((step) => step.id === id)
  const steps = bindableSteps(def, describe, place === 'output' ? undefined : holder)
  return {
    sources,
    inputs: (def.inputs ?? []).map((input) => input.name),
    steps: steps.map((id) => ({ id, name: stepOf(id)?.name || id })),
    event,
    inputTypes: Object.fromEntries((def.inputs ?? []).map((input) => [input.name, input.schema?.type ?? 'string'])),
    schemas: Object.fromEntries(steps.map((id) => {
      const step = stepOf(id)
      return [id, step?.schema ?? (step && describe(step.kind)?.output.schema)]
    })),
  }
}

/** The type of what a binding reads, where its source says: text once it's converted, an input's type, or the schema at a step's pointer. */
export function bindingType(binding: WorkflowBinding | undefined, options: BindingOptions): ValueType | undefined {
  if (!binding) return undefined
  if (binding.as) return 'string'
  const raw = binding as Raw
  const pointer = typeof raw.pointer === 'string' ? raw.pointer : ''
  if (typeof raw.input === 'string') return pointer ? undefined : options.inputTypes?.[raw.input]
  if (typeof raw.step === 'string') return typeAt(options.schemas?.[raw.step], pointer)
  return undefined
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

/**
 * Text that edits a value, kept as typed while it reads as the value, and shown afresh when the value
 * moves on its own, as on undo.
 */
export function syncedText<T>(value: Accessor<T>, show: (value: T) => string, read: (text: string) => T | undefined) {
  const [text, setText] = createSignal(show(value()))
  createEffect(on(value, (next, previous) => !same(next, previous) && !same(next, read(text())) && setText(show(next)), { defer: true }))
  return [text, setText] as const
}

const numberOf = (text: string): number | undefined => (text.trim() === '' || !Number.isFinite(Number(text)) ? undefined : Number(text))

/** JSON as typed, when it parses to the kind asked for. */
function readJson(text: string, kind: 'object' | 'array' | 'json'): { value: JsonValue } | { problem: string } {
  let value: JsonValue
  try {
    value = JSON.parse(text) as JsonValue
  } catch {
    return { problem: 'This isn’t valid JSON yet, so the binding keeps the last that was.' }
  }
  if (kind === 'array' && !Array.isArray(value)) return { problem: 'This takes a JSON list, such as ["a", "b"].' }
  if (kind === 'object' && !isTable(value)) return { problem: 'This takes a JSON table, such as { "a": 1 }.' }
  return { value }
}

type LiteralProps = { label: string; value: JsonValue | undefined; optional?: boolean; placeholder?: string; onChange(value: JsonValue | undefined): void }

/** A value as text, written as the text itself. Anything else already there shows as JSON until it's edited. */
function TextLiteral(props: LiteralProps) {
  const show = (value: JsonValue | undefined) => (value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value))
  const read = (text: string) => (props.optional && text === '' ? undefined : text)
  const [text, setText] = syncedText(() => props.value, show, read)
  return (
    <TextInput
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

/** A number. What isn't one yet stays on screen and out of the binding. */
function NumberLiteral(props: LiteralProps) {
  const [text, setText] = syncedText(() => props.value, (value) => (value == null ? '' : String(value)), numberOf)
  return (
    <TextInput
      type="number"
      aria-label={props.label}
      placeholder={props.placeholder}
      value={text()}
      onInput={(event) => {
        const next = event.currentTarget.value
        setText(next)
        const value = numberOf(next)
        if (value !== undefined || (props.optional && next === '')) props.onChange(value)
      }}
    />
  )
}

/** True or false: a toggle, or with `optional`, a choice that can also be no value. */
function BooleanLiteral(props: LiteralProps) {
  return (
    <Show
      when={props.optional}
      fallback={
        <label class="g-check workflow-binding-check">
          <input type="checkbox" aria-label={props.label} checked={props.value === true} onChange={(event) => props.onChange(event.currentTarget.checked)} />
          {props.value === true ? 'True' : 'False'}
        </label>
      }
    >
      <select class="g-input" aria-label={props.label} value={typeof props.value === 'boolean' ? String(props.value) : ''} onChange={(event) => props.onChange(event.currentTarget.value === '' ? undefined : event.currentTarget.value === 'true')}>
        <option value="">{props.placeholder ?? 'None'}</option>
        <option value="true">True</option>
        <option value="false">False</option>
      </select>
    </Show>
  )
}

/** JSON, for a table, a list or a value of no known type. What doesn't parse to that stays on screen and out of the binding. */
function JsonLiteral(props: LiteralProps & { kind: 'object' | 'array' | 'json' }) {
  const read = (text: string) => {
    if (props.optional && text === '') return undefined
    const result = readJson(text, props.kind)
    return 'value' in result ? result.value : undefined
  }
  const [text, setText] = syncedText(() => props.value, (value) => (value === undefined ? '' : JSON.stringify(value)), read)
  const problem = () => {
    if (props.optional && text() === '') return null
    const result = readJson(text(), props.kind)
    return 'problem' in result ? result.problem : null
  }
  return (
    <div class="workflow-binding-json">
      <TextInput
        class="g-input workflow-inspector-mono"
        aria-label={props.label}
        placeholder={props.placeholder}
        value={text()}
        onInput={(event) => {
          setText(event.currentTarget.value)
          const value = read(event.currentTarget.value)
          if (value !== undefined || (props.optional && event.currentTarget.value === '')) props.onChange(value)
        }}
      />
      <Show when={problem()}>{(message) => <span class="g-field-error">{message()}</span>}</Show>
    </div>
  )
}

const FORMATS: { value: 'text' | 'json'; label: string }[] = [
  { value: 'text', label: 'Text' },
  { value: 'json', label: 'JSON' },
]

/**
 * A value a binding gives: a literal, or a fallback for when what it reads is missing. It's edited as
 * `type` says: text, a number, a toggle, or JSON for a table or a list. With no type to go on, it's text
 * or JSON as picked, so `1` is never taken for a number by accident. Empty is no value when `optional`.
 */
export function LiteralInput(props: LiteralProps & { type?: ValueType }) {
  const [format, setFormat] = createSignal<'text' | 'json'>(untrack(() => (props.value === undefined || typeof props.value === 'string' ? 'text' : 'json')))
  /** Switching between text and JSON reads what's there the other way, where it can. */
  const reformat = (next: 'text' | 'json') => {
    setFormat(next)
    const value = props.value
    if (next === 'json' && typeof value === 'string') {
      const parsed = readJson(value, 'json')
      if ('value' in parsed) props.onChange(parsed.value)
    } else if (next === 'text' && value !== undefined && typeof value !== 'string') props.onChange(JSON.stringify(value))
  }
  return (
    <Switch>
      <Match when={props.type === 'string'}><TextLiteral {...props} /></Match>
      <Match when={props.type === 'number'}><NumberLiteral {...props} /></Match>
      <Match when={props.type === 'boolean'}><BooleanLiteral {...props} /></Match>
      <Match when={props.type === 'object' || props.type === 'array'}><JsonLiteral {...props} kind={props.type as 'object' | 'array'} /></Match>
      <Match when={!props.type}>
        <select class="g-input workflow-binding-format" aria-label={`${props.label} format`} value={format()} onChange={(event) => reformat(event.currentTarget.value as 'text' | 'json')}>
          <For each={FORMATS}>{(each) => <option value={each.value}>{each.label}</option>}</For>
        </select>
        <Show when={format() === 'json'} fallback={<TextLiteral {...props} />}>
          <JsonLiteral {...props} kind="json" />
        </Show>
      </Match>
    </Switch>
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
export function BindingEditor(props: {
  label: string
  binding: WorkflowBinding
  options: BindingOptions
  /** The type the value it gives should be, when the place it fills says: a value or a fallback is edited as one. */
  type?: ValueType
  fold: string
  onChange(next: WorkflowBinding, fold?: string): void
}) {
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
            <LiteralInput label={`${props.label} value`} type={props.type} value={raw().literal as JsonValue} onChange={(value) => set({ literal: value ?? '' }, 'literal')} />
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
          <LiteralInput label={`${props.label} fallback`} type={props.type} value={props.binding.fallback} optional placeholder="When it’s missing: nothing" onChange={(value) => set({ fallback: value }, 'fallback')} />
          <select class="g-input workflow-binding-as" aria-label={`${props.label} conversion`} value={props.binding.as ?? ''} onChange={(event) => set({ as: event.currentTarget.value || undefined }, 'as')}>
            <For each={CONVERSIONS}>{(conversion) => <option value={conversion.value}>{conversion.label}</option>}</For>
          </select>
        </div>
      </Show>
    </div>
  )
}

/** A name a binding fills, as a workflow's inputs declare it. */
export type BindingSlot = { name: string; required?: boolean; hint?: string; type?: ValueType }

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
                  {(each) => <BindingEditor label={name} binding={each()} options={props.options} type={slot(name)?.type} fold={`${props.fold}:${name}`} onChange={(next, fold) => bind(name, next, fold)} />}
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
