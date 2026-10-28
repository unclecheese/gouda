import { createSignal, For, Match, Show, Switch } from 'solid-js'
import { Alert, Button, Dialog, Field, TextInput } from '@gouda/ui/kit.tsx'
import type { LoadedWorkflow, WorkflowInput, WorkflowValue } from '../contract.ts'
import { dialogSubmit } from './dialog-submit.ts'

// What a field holds while it is edited: the text typed, the index of the chosen enum value
// ('' for none), or whether a checkbox is ticked.
type Draft = string | boolean

/** A field's draft, from the value it starts with: the one given, else the input's default. */
const initialDraft = (input: WorkflowInput, value = input.default): Draft => {
  if (input.schema?.type === 'boolean') return value === true
  if (input.schema?.enum) return value == null ? '' : String(input.schema.enum.indexOf(value as string | number | boolean))
  return value == null ? '' : String(value)
}

/** The value a draft stands for, `undefined` when it is left empty, or the reason it can't be used. */
function parseDraft(input: WorkflowInput, draft: Draft): { value?: WorkflowValue; error?: string } {
  if (typeof draft === 'boolean') return { value: draft }
  if (input.schema?.enum) return draft === '' ? {} : { value: input.schema.enum[Number(draft)] }
  if (!draft.trim()) return {}
  if (input.schema?.type !== 'number') return { value: draft }
  const number = Number(draft)
  return Number.isFinite(number) ? { value: number } : { error: 'Enter a number.' }
}

/**
 * "Run <workflow>": one field per declared input, typed by its schema, starting from `values` where it gives one.
 * `fixed` inputs aren't asked for, since what the run is on settles them, and `on` names that. `where` says which
 * worktree the run goes in, when that isn't the one on screen.
 */
export function StartDialog(props: {
  workflow: LoadedWorkflow
  values?: Record<string, WorkflowValue>
  fixed?: Record<string, WorkflowValue>
  on?: string
  where?: string
  start(inputs: Record<string, WorkflowValue>): Promise<void>
  onClose(): void
}) {
  const inputs = () => (props.workflow.inputs ?? []).filter((input) => !Object.hasOwn(props.fixed ?? {}, input.name))
  const [drafts, setDrafts] = createSignal<Record<string, Draft>>(
    Object.fromEntries(inputs().map((input) => [input.name, initialDraft(input, props.values?.[input.name] ?? input.default)])),
  )
  const [touched, setTouched] = createSignal<ReadonlySet<string>>(new Set())
  const { busy, error, submit: run } = dialogSubmit(() => props.onClose())

  const parsed = (input: WorkflowInput) => parseDraft(input, drafts()[input.name] ?? '')
  const missing = (input: WorkflowInput) => !!input.required && parsed(input).value === undefined && !parsed(input).error
  const fieldError = (input: WorkflowInput) => parsed(input).error ?? (missing(input) && touched().has(input.name) ? 'A value is required.' : null)
  const ready = () => !busy() && inputs().every((input) => !parsed(input).error && !missing(input))

  const edit = (input: WorkflowInput, draft: Draft) => {
    setDrafts((current) => ({ ...current, [input.name]: draft }))
    setTouched((current) => new Set(current).add(input.name))
  }

  const submit = async () => {
    if (!ready()) return
    const values: Record<string, WorkflowValue> = { ...props.fixed }
    for (const input of inputs()) {
      const { value } = parsed(input)
      if (value !== undefined) values[input.name] = value
    }
    await run(() => props.start(values))
  }

  const label = (input: WorkflowInput) => `${input.label ?? input.name}${input.required ? ' *' : ''}`

  return (
    <Dialog
      title={`Run ${props.workflow.name}`}
      onClose={() => !busy() && props.onClose()}
      width={480}
      footer={
        <>
          <Button disabled={busy()} onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" disabled={!ready()} onClick={() => void submit()}>{busy() ? 'Starting…' : 'Run'}</Button>
        </>
      }
    >
      <div class="workflows-start">
        <Show when={props.where}>{(where) => <p class="workflows-start-where">Runs{props.on ? ` on ${props.on}` : ''} in {where()}.</p>}</Show>
        <For each={inputs()} fallback={<p class="workflows-start-empty">This workflow needs no inputs.</p>}>
          {(input, index) => (
            <Switch>
              <Match when={input.schema?.type === 'boolean'}>
                <div class="g-field">
                  <label class="g-check">
                    <input type="checkbox" checked={drafts()[input.name] === true} onChange={(e) => edit(input, e.currentTarget.checked)} />
                    {label(input)}
                  </label>
                  <Show when={input.description}><span class="g-field-hint">{input.description}</span></Show>
                </div>
              </Match>
              <Match when={input.schema?.enum}>
                {(choices) => (
                  <Field label={label(input)} hint={input.description} error={fieldError(input)}>
                    <select class="g-input" aria-label={input.label ?? input.name} value={drafts()[input.name] as string} onChange={(e) => edit(input, e.currentTarget.value)}>
                      <Show when={input.default == null}><option value="">Choose…</option></Show>
                      <For each={choices()}>{(choice, at) => <option value={String(at())}>{String(choice)}</option>}</For>
                    </select>
                  </Field>
                )}
              </Match>
              <Match when={true}>
                <Field label={label(input)} hint={input.description} error={fieldError(input)}>
                  <TextInput
                    autofocus={index() === 0}
                    aria-label={input.label ?? input.name}
                    inputmode={input.schema?.type === 'number' ? 'decimal' : undefined}
                    aria-invalid={fieldError(input) ? 'true' : undefined}
                    value={drafts()[input.name] as string}
                    onInput={(e) => edit(input, e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return
                      e.preventDefault()
                      void submit()
                    }}
                  />
                </Field>
              </Match>
            </Switch>
          )}
        </For>
      </div>
      <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
    </Dialog>
  )
}
