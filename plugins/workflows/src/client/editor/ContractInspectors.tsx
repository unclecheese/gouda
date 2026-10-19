import { createResource, createSignal, For, Index, Show } from 'solid-js'
import { Button, Field, Label, TextInput } from '@gouda/ui/kit.tsx'
import type { StepKindDescription, WorkflowDef, WorkflowOutput, WorkflowTrigger, WorkflowTriggerOn, WorkflowTriggerState } from '../../contract.ts'
import {
  CADENCE_KEYS,
  type CadenceKey,
  cadenceInWords,
  durationInWords,
  EVERY_MAX_MS,
  EVERY_MIN_MS,
  EVERY_UNITS,
  knownTimezone,
  nextOccurrences,
  occurrenceInWords,
  parseDaily,
  SCHEDULE_KEYS,
  systemTimezone,
  timeInWords,
  triggerCadence,
  triggerTimezone,
  WEEKDAY_NAMES,
  WEEKDAYS,
} from '../../cadence.ts'
import { PULL_FILTER_KEYS, PULL_TRIGGER_EVENTS, TRIGGER_EVENT_FIELDS, TRIGGER_EVENTS, TRIGGER_LABEL } from '../../triggers.ts'
import { BindingEditor, bindingOptions, NamedBindings } from './BindingEditor.tsx'
import { freeName, moved, nameProblem, setList } from './edits.ts'
import { CardHead, CommitText, FieldProblems, JsonText, type Edit } from './Inspector.tsx'
import { useProblems } from './problems.ts'

type Props = { def: WorkflowDef; describe(kind: string): StepKindDescription | undefined; edit: Edit }

/** The values a run promises when it ends: each read from a step's result and checked against its schema. */
export function OutputsInspector(props: Props) {
  const problems = useProblems()
  const outputs = () => props.def.outputs ?? []
  const write = (next: WorkflowOutput[], fold?: string) => props.edit(setList(props.def, 'outputs', next), fold)
  const patch = (index: number, change: Partial<WorkflowOutput>, fold?: string) =>
    write(outputs().map((output, i) => {
      if (i !== index) return output
      const next = { ...output, ...change }
      if (next.required !== false) delete next.required
      return next
    }), fold)
  const add = () => {
    const name = freeName(outputs().map((output) => output.name), 'output')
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
            <FieldProblems messages={problems.item('output', index)} />
            <CommitText label="Name" mono value={output().name} problem={(next) => nameProblem(props.def, 'outputs', output().name, next)} onCommit={(name) => patch(index, { name })} />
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
/** A list of names written as one line, split on commas when the field is left. */
function NameList(props: { label: string; hint: string; value: string[] | undefined; onChange(next: string[] | undefined): void }) {
  const [text, setText] = createSignal<string | null>(null)
  return (
    <Field label={props.label} hint={props.hint}>
      <TextInput
        class="g-input workflow-inspector-mono"
        aria-label={props.label}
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

const BranchPatterns = (props: { value: string[] | undefined; onChange(next: string[] | undefined): void }) => (
  <NameList label="Branches" hint="Patterns separated by commas, such as main or release/*. Empty for any branch." value={props.value} onChange={props.onChange} />
)

const DRAFT_CHOICES = [
  { value: '', label: 'Drafts and ready ones' },
  { value: 'false', label: 'Ready ones only' },
  { value: 'true', label: 'Drafts only' },
]

/** Which pull requests a pull request's trigger fires for: by author, draft or not, and label. */
function PullFilters(props: { trigger: WorkflowTrigger; onChange(change: Partial<WorkflowTrigger>): void }) {
  return (
    <>
      <NameList label="Authors" hint="GitHub logins separated by commas. Empty for anyone." value={props.trigger.authors} onChange={(authors) => props.onChange({ authors })} />
      <Field label="Drafts">
        <select
          class="g-input"
          aria-label="Drafts"
          value={props.trigger.draft === undefined ? '' : String(props.trigger.draft)}
          onChange={(event) => props.onChange({ draft: event.currentTarget.value === '' ? undefined : event.currentTarget.value === 'true' })}
        >
          <For each={DRAFT_CHOICES}>{(choice) => <option value={choice.value}>{choice.label}</option>}</For>
        </select>
      </Field>
      <NameList label="Labels" hint="Label names separated by commas, any of which will do. Empty for any." value={props.trigger.labels} onChange={(labels) => props.onChange({ labels })} />
    </>
  )
}

/**
 * What changes when a trigger moves to another event: a schedule starts daily at 09:00 with no branches, anything else
 * has no cadence or zone, and only a pull request's event keeps its pull request filters.
 */
function onEvent(event: WorkflowTriggerOn): Partial<WorkflowTrigger> {
  const cleared = Object.fromEntries([...SCHEDULE_KEYS, ...(PULL_TRIGGER_EVENTS.has(event) ? [] : PULL_FILTER_KEYS)].map((key) => [key, undefined]))
  return event === 'schedule' ? { on: event, branches: undefined, ...cleared, daily: '09:00' } : { on: event, ...cleared }
}

/** A duration's count and unit as `every` writes them, or nothing when it isn't written that way. */
const everyParts = (every: string | undefined) => {
  const match = /^(\d*)([mhd])$/.exec(every ?? '')
  return { amount: match?.[1] ?? '', unit: match?.[2] ?? 'h' }
}

/**
 * Where a schedule the file holds stands in the project: the row with its id, or for one without an id,
 * the row with its cadence and zone.
 */
function standingOf(trigger: WorkflowTrigger, schedules: readonly WorkflowTriggerState[]): WorkflowTriggerState | undefined {
  if (trigger.id) return schedules.find((each) => each.triggerId === trigger.id)
  const read = triggerCadence(trigger)
  const zone = triggerTimezone(trigger)
  return read ? schedules.find((each) => each.triggerId.startsWith('~') && each.schedule!.cadence === cadenceInWords(read) && each.schedule!.timezone === zone) : undefined
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/**
 * A schedule's cadence (every so often, daily at a time, or weekly on a day at a time), its zone, and when
 * it next runs, counted from when the project switched it on once it has been, and from now until then.
 */
function SchedulePicker(props: { trigger: WorkflowTrigger; fold: string; anchorAt?: number | null; onChange(change: Partial<WorkflowTrigger>, fold?: string): void }) {
  const repeats = (): CadenceKey => CADENCE_KEYS.find((key) => props.trigger[key] !== undefined) ?? 'daily'
  const weekly = () => /^(\S*) ?(.*)$/.exec(props.trigger.weekly ?? '')!
  const time = () => {
    const read = parseDaily(repeats() === 'weekly' ? weekly()[2] : props.trigger.daily)
    return read ? timeInWords(read) : ''
  }
  const day = () => weekly()[1]!.toLowerCase() || 'mon'
  const every = () => everyParts(props.trigger.every)
  const cadence = (change: Partial<Record<CadenceKey, string>>, fold?: string) => props.onChange({ every: undefined, daily: undefined, weekly: undefined, ...change }, fold)
  const choose = (key: CadenceKey) => {
    const at = time() || '09:00'
    cadence(key === 'every' ? { every: '1h' } : key === 'daily' ? { daily: at } : { weekly: `${day()} ${at}` })
  }
  const setTime = (at: string) => cadence(repeats() === 'weekly' ? { weekly: `${day()} ${at}` } : { daily: at }, `${props.fold}:time`)
  const zones = () => {
    const known = Intl.supportedValuesOf('timeZone')
    const own = props.trigger.timezone
    return own && !known.includes(own) ? [own, ...known] : known
  }
  const runs = () => {
    const read = triggerCadence(props.trigger)
    const zone = triggerTimezone(props.trigger)
    return read && knownTimezone(zone) ? nextOccurrences(read, Date.now(), zone, 3, props.anchorAt ?? undefined).map((instant) => occurrenceInWords(instant, zone)) : []
  }
  return (
    <>
      <div class="g-field">
        <Label>Cadence</Label>
        <div class="workflow-binding-row">
          <select class="g-input workflow-schedule-repeats" aria-label="Repeats" value={repeats()} onChange={(event) => choose(event.currentTarget.value as CadenceKey)}>
            <option value="every">Every</option>
            <option value="daily">Daily</option>
            <option value="weekly">Weekly</option>
          </select>
          <Show when={repeats() === 'every'}>
            <TextInput type="number" aria-label="Every" min={1} value={every().amount} onInput={(event) => cadence({ every: `${event.currentTarget.value}${every().unit}` }, `${props.fold}:every`)} />
            <select class="g-input" aria-label="Unit" value={every().unit} onChange={(event) => cadence({ every: `${every().amount}${event.currentTarget.value}` })}>
              <For each={EVERY_UNITS}>{(each) => <option value={each.unit}>{each.noun}s</option>}</For>
            </select>
          </Show>
          <Show when={repeats() === 'weekly'}>
            <select class="g-input" aria-label="Day" value={day()} onChange={(event) => cadence({ weekly: `${event.currentTarget.value} ${time() || '09:00'}` })}>
              <For each={WEEKDAYS}>{(each, index) => <option value={each}>{WEEKDAY_NAMES[index()]}</option>}</For>
            </select>
          </Show>
          <Show when={repeats() !== 'every'}>
            <TextInput type="time" aria-label="Time" value={time()} onInput={(event) => setTime(event.currentTarget.value)} />
          </Show>
        </div>
        <Show when={repeats() === 'every'}>
          <span class="g-field-hint">From {durationInWords(EVERY_MIN_MS)} to {durationInWords(EVERY_MAX_MS)}.</span>
        </Show>
      </div>
      <Field label="Timezone">
        <select class="g-input" aria-label="Timezone" value={props.trigger.timezone ?? ''} onChange={(event) => props.onChange({ timezone: event.currentTarget.value || undefined })}>
          <option value="">System ({systemTimezone()})</option>
          <For each={zones()}>{(zone) => <option value={zone}>{zone}</option>}</For>
        </select>
      </Field>
      <div class="g-field">
        <Label>Next three runs</Label>
        <Show when={runs().length} fallback={<span class="workflow-inspector-none">Shown once the cadence and timezone read.</span>}>
          <ol class="workflow-schedule-runs" aria-label="Next three runs">
            <For each={runs()}>{(run) => <li>{run}</li>}</For>
          </ol>
        </Show>
        <span class="g-field-hint">Each run gets a new worktree off the default branch, and only while Gouda is open.</span>
      </div>
    </>
  )
}

/** A free id for a schedule, made from the workflow's name and how often it repeats, such as "nightly-daily". */
const freeId = (triggers: readonly WorkflowTrigger[], trigger: WorkflowTrigger, name: string) =>
  freeName(triggers.flatMap((each) => (each.id ? [each.id] : [])), slug(`${name} ${CADENCE_KEYS.find((key) => trigger[key] !== undefined) ?? ''}`) || 'schedule')

/** What starts the workflow on its own: each trigger's event, the branches it fires on, and the inputs it fills from the event. */
export function TriggersInspector(props: Props & { schedules?(): Promise<WorkflowTriggerState[]> }) {
  const problems = useProblems()
  const [schedules] = createResource(async () => (await props.schedules?.().catch(() => undefined)) ?? [])
  const triggers = () => props.def.triggers ?? []
  const write = (next: WorkflowTrigger[], fold?: string) => props.edit(setList(props.def, 'triggers', next), fold)
  const patch = (index: number, change: Partial<WorkflowTrigger>, fold?: string) =>
    write(triggers().map((trigger, i) => {
      if (i !== index) return trigger
      const next: WorkflowTrigger = { ...trigger, ...change }
      if (!next.id) delete next.id
      if (!next.branches) delete next.branches
      if (!next.with) delete next.with
      for (const key of [...SCHEDULE_KEYS, ...PULL_FILTER_KEYS]) if (next[key] === undefined) delete next[key]
      return next
    }), fold)
  const slots = () =>
    (props.def.inputs ?? []).map((input) => ({ name: input.name, required: input.required === true && input.default == null, hint: input.description, type: input.schema?.type ?? 'string' }))
  return (
    <div class="workflow-inspector-body">
      <p class="workflow-inspector-note">What starts a run on its own. Nothing fires until the trigger is switched on for the project in the Workflows section.</p>
      <Index each={triggers()}>
        {(trigger, index) => (
          <section class="workflow-inspector-card" aria-label={`Trigger ${index + 1}`}>
            <CardHead title={TRIGGER_LABEL[trigger().on] ?? trigger().on} noun="trigger" index={index} count={triggers().length} onMove={(by) => write(moved(triggers(), index, by))} onRemove={() => write(triggers().filter((_, i) => i !== index))} />
            <FieldProblems messages={problems.item('trigger', index)} />
            <Field label="Event">
              <select class="g-input" aria-label="Event" value={trigger().on} onChange={(event) => patch(index, onEvent(event.currentTarget.value as WorkflowTriggerOn))}>
                <For each={TRIGGER_EVENTS}>{(on) => <option value={on}>{TRIGGER_LABEL[on]}</option>}</For>
              </select>
            </Field>
            <Show when={trigger().on === 'schedule'} fallback={<BranchPatterns value={trigger().branches} onChange={(branches) => patch(index, { branches })} />}>
              <SchedulePicker
                trigger={trigger()}
                fold={`trigger:${index}`}
                anchorAt={standingOf(trigger(), schedules() ?? [])?.schedule?.anchorAt}
                onChange={(change, fold) => patch(index, change, fold)}
              />
              <Show when={!trigger().id}>
                <div class="workflow-inspector-note workflow-binding-row">
                  <span>Give this schedule an id so edits keep its switch and history</span>
                  <Button variant="quiet" onClick={() => patch(index, { id: freeId(triggers(), trigger(), props.def.name) })}>Add id</Button>
                </div>
              </Show>
            </Show>
            <Show when={PULL_TRIGGER_EVENTS.has(trigger().on)}>
              <PullFilters trigger={trigger()} onChange={(change) => patch(index, change)} />
            </Show>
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
