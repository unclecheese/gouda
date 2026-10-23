import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { LoadedWorkflow, WorkflowCheck, WorkflowCondition, WorkflowDef, WorkflowSource, WorkflowTriggers } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { CONDITION_OPERATORS, PRESENCE_OPERATORS } from '@gouda/plugin-workflows/condition-operators.ts'
import { parseWorkflowToml } from '@gouda/plugin-workflows/toml.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { mountShell } from './editor-support.tsx'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetRuns()
})
afterEach(cleanup)

const F = '/v1/worktrees/w1/workflow-files'

const TRIAGE = `format_version = 1
name = "Triage"

[[inputs]]
name = "issue"

[[inputs]]
name = "branch"
required = true

[[steps]]
id = "plan"
name = "Plan"
prompt = "Plan \${inputs.issue}"
schema_json = '{"type":"object"}'

[[steps]]
id = "chat"
name = "Chat"
prompt = "Talk it over"

[[steps]]
id = "check"
name = "Check"
kind = "if"
condition = { left = { step = "plan", pointer = "/ok" }, op = "eq", right = { literal = true } }
branches = { true = "ship", otherwise = "stop" }

[[steps]]
id = "ship"
name = "Ship"
after = ["check"]
prompt = "Ship it"

[[steps]]
id = "stop"
name = "Stop"
after = ["check"]
prompt = "Stop"

[[steps]]
id = "beside"
name = "Beside"
kind = "decide"
after = []
prompt = "Pick one"
`

const loaded = (text: string, file: string, layer: LoadedWorkflow['layer'] = 'repo'): LoadedWorkflow => ({ ...parseWorkflowToml(text, file), id: `${layer}:${file}`, layer, file })

const FIX = loaded(`format_version = 1
name = "Fix"

[[inputs]]
name = "test"
required = true
description = "The failing test."

[[inputs]]
name = "attempts"
schema_json = '{"type":"number"}'
default_json = "2"

[[steps]]
id = "fix"
name = "Fix"
`, 'fix')

const POLISH = loaded('format_version = 1\nname = "Polish"\n[[steps]]\nid = "polish"\nname = "Polish"\n', 'polish', 'user')

const source = (text: string): WorkflowSource => ({
  id: 'repo:triage',
  layer: 'repo',
  file: 'triage',
  path: '/code/alpha/.gouda/workflows/triage.toml',
  text,
  hash: `hash of ${text}`,
  definition: parseWorkflowToml(text, 'triage'),
  problems: [],
})

const check = (body: { text: string }): WorkflowCheck => {
  try {
    return { definition: parseWorkflowToml(body.text, 'triage'), problems: [], toml: body.text }
  } catch (error) {
    return { definition: null, problems: [(error as Error).message], toml: null }
  }
}

/** Mounts the shell and opens triage.toml, holding `text`, in the editor's Outline. */
async function openTriage(text = TRIAGE) {
  const fake = mountShell({
    '/v1/worktrees/w1/workflows': { workflows: [loaded(text, 'triage'), FIX, POLISH], errors: [] },
    '/v1/workflow-runs?limit=10': [],
    '/v1/workflow-runs/worktrees': [],
    '/v1/workflows/catalog': { kinds: [] },
    [`${F}/repo/triage`]: source(text),
    [`${F}/repo/triage/draft`]: null,
    [`POST ${F}/repo/triage/validate`]: check,
    [`PUT ${F}/repo/triage`]: (body: { text: string }) => source(body.text),
  })
  fireEvent.click((await screen.findAllByTitle('Flows')).find((el) => el.classList.contains('section-item'))!)
  const row = await waitFor(() => screen.getAllByRole('listitem').find((item) => item.textContent?.includes('Triage'))!)
  fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
  await screen.findByRole('listbox', { name: 'Steps' })
  return fake
}

const steps = () => within(screen.getByRole('listbox', { name: 'Steps' }))
const pick = (name: string) => fireEvent.click(steps().getByRole('option', { name: new RegExp(`^${name}`) }))
const part = (name: string) => fireEvent.click(within(screen.getByRole('listbox', { name: 'Workflow parts' })).getByRole('option', { name: new RegExp(`^${name}`) }))
const inspector = () => within(screen.getByRole('region', { name: 'Inspector' }))
const group = (name: string) => within(inspector().getByRole('group', { name }))
const select = (name: string | RegExp, scope = inspector()) => scope.getByRole('combobox', { name }) as HTMLSelectElement
const choices = (name: string | RegExp, scope = inspector()) => [...select(name, scope).options].map((option) => option.textContent)
const choose = (name: string | RegExp, value: string, scope = inspector()) => fireEvent.change(select(name, scope), { target: { value } })
const type = (name: string | RegExp, value: string, scope = inspector()) => fireEvent.input(scope.getByRole('textbox', { name }), { target: { value } })
const commit = (name: string | RegExp, value: string, scope = inspector()) => fireEvent.change(scope.getByRole('textbox', { name }), { target: { value } })
const button = (name: string | RegExp, scope = inspector()) => scope.getByRole('button', { name })
const tab = (name: string) => screen.getByRole('tab', { name })

const addStep = async (label: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
  fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: label }))
}

/** The definition the editor now holds, read back from the TOML the Outline wrote. */
function written(): WorkflowDef {
  fireEvent.click(tab('Code'))
  const text = codeEditor(document, 'Workflow TOML').text()
  fireEvent.click(tab('Outline'))
  return parseWorkflowToml(text, 'triage')
}
const stepOf = (def: WorkflowDef, id: string) => def.steps.find((step) => step.id === id)!

test('a binding only offers the sources and steps its place may read', async () => {
  await openTriage()
  pick('Check')
  const comparison = group('Comparison')
  expect(choices('Comparison left reads', comparison)).toEqual(['A value', 'An input', 'A step’s result'])
  expect(choices('Comparison left step', comparison)).toEqual(['Plan'])
  choose('Comparison left reads', 'input', comparison)
  expect(choices('Comparison left input', comparison)).toEqual(['issue', 'branch'])
  choose('Comparison left input', 'branch', comparison)
  type('Comparison left pointer', '/name', comparison)
  type('Comparison left fallback', 'main', comparison)
  choose('Comparison left conversion', 'text', comparison)
  expect(stepOf(written(), 'check').condition).toEqual({ left: { input: 'branch', pointer: '/name', fallback: 'main', as: 'text' }, op: 'eq', right: { literal: true } })

  part('Outputs')
  fireEvent.click(button('Add output'))
  expect(choices('From reads')).toEqual(['A step’s result'])
  expect(choices('From step')).toEqual(['Plan', 'Check', 'Beside'])

  part('Triggers')
  fireEvent.click(button('Add trigger'))
  choose('Event', 'worktree-created')
  fireEvent.click(button('Fill branch'))
  expect(choices('branch reads')).toEqual(['A value', 'The event'])
  expect(inspector().getByText('Its branch', { selector: '.g-field-hint' })).toBeTruthy()
  expect(written().triggers).toEqual([{ on: 'worktree-created', with: { branch: { event: '/worktree/branch' } } }])

  pick('Plan')
  await addStep('For each')
  expect(choices('List reads')).toEqual(['A step’s result'])
  expect(choices('List step')).toEqual(['Pick a step…', 'Plan'])
})

const ALL_OPERATORS: WorkflowCondition = {
  all: CONDITION_OPERATORS.map((op) => (PRESENCE_OPERATORS.has(op) ? { left: { input: 'issue' }, op } : { left: { step: 'plan', pointer: `/${op}` }, op, right: { literal: op === 'in' ? ['a', 1] : 3 } })),
}

test('the condition builder shows and writes back every operator, and builds conditions from nothing', async () => {
  const text = TRIAGE.replace(/^condition = .*$/m, `condition = ${JSON.stringify(ALL_OPERATORS).replace(/"(\w+)":/g, '$1 = ')}`)
  expect(parseWorkflowToml(text, 'triage').steps[2]!.condition).toEqual(ALL_OPERATORS)
  await openTriage(text)
  pick('Check')
  expect(CONDITION_OPERATORS.map((_, index) => select(`Comparison ${index + 1} operator`).value)).toEqual(CONDITION_OPERATORS)
  expect(group('Comparison 9').queryByRole('group', { name: 'Comparison 9 right' })).toBeNull()
  choose('Condition matches', 'any')
  choose('Condition matches', 'all')
  expect(stepOf(written(), 'check').condition).toEqual(ALL_OPERATORS)

  fireEvent.click(button('Remove condition'))
  expect(stepOf(written(), 'check').condition).toBeUndefined()
  fireEvent.click(button('Add a comparison'))
  for (const op of CONDITION_OPERATORS) {
    choose('Comparison operator', op)
    const comparison = stepOf(written(), 'check').condition as Extract<WorkflowCondition, { op: string }>
    expect(comparison.op).toBe(op)
    expect(comparison.right === undefined).toBe(PRESENCE_OPERATORS.has(op))
    expect(screen.queryByRole('group', { name: 'Comparison right' }) == null).toBe(PRESENCE_OPERATORS.has(op))
  }
  choose('Comparison operator', 'in')
  type('Comparison right value', '["a", 2]')
  fireEvent.click(button('Add another'))
  fireEvent.click(button('Add a group to condition'))
  choose('Group 3 matches', 'all')
  choose('Comparison 3.1 operator', 'present')
  expect(stepOf(written(), 'check').condition).toEqual({
    all: [
      { left: { step: 'plan' }, op: 'in', right: { literal: ['a', 2] } },
      { left: { step: 'plan' }, op: 'eq', right: { literal: '' } },
      { all: [{ left: { step: 'plan' }, op: 'present' }] },
    ],
  })
  fireEvent.click(button('Remove comparison 2'))
  expect((stepOf(written(), 'check').condition as { all: unknown[] }).all).toHaveLength(2)
})

test('branch pickers only offer steps that wait on the branching step', async () => {
  await openTriage()
  pick('Check')
  expect(choices('When it holds')).toEqual(['Nothing', 'Ship', 'Stop'])
  choose('Otherwise', '')
  expect(stepOf(written(), 'check').branches).toEqual({ true: 'ship' })

  pick('Beside')
  expect(inspector().queryByRole('button', { name: 'Add branch' })).toBeNull()
  expect(inspector().getByText(/Only steps that wait on this one can be branched to/)).toBeTruthy()

  pick('Stop')
  choose('Also wait on', 'beside')
  pick('Beside')
  fireEvent.click(button('Add branch'))
  expect(choices('Verdict yes goes to')).toEqual(['Stop'])
  commit('Verdict yes', 'approve')
  expect(stepOf(written(), 'beside').branches).toEqual({ approve: 'stop' })
  fireEvent.click(button('Remove verdict approve'))
  expect(stepOf(written(), 'beside').branches).toBeUndefined()
})

test('a value is edited as the type of what it fills, and as text or JSON when nothing says', async () => {
  const typed = TRIAGE
    .replace(`schema_json = '{"type":"object"}'`, `schema_json = '{"type":"object","properties":{"ok":{"type":"boolean"},"tries":{"type":"integer"},"tags":{"type":"array"}}}'`)
    .replace(/^condition = .*$/m, 'condition = { all = [{ left = { step = "plan", pointer = "/ok" }, op = "eq", right = { literal = true } }, { left = { step = "plan", pointer = "/tries" }, op = "gt", right = { literal = 1 } }, { left = { step = "plan", pointer = "/tags" }, op = "eq", right = { literal = ["a"] } }, { left = { step = "plan", pointer = "/other" }, op = "eq", right = { literal = "1" } }] }')
  await openTriage(typed)
  pick('Check')
  const ok = inspector().getByRole('checkbox', { name: 'Comparison 1 right value' }) as HTMLInputElement
  expect(ok.checked).toBe(true)
  fireEvent.click(ok)
  fireEvent.input(inspector().getByRole('spinbutton', { name: 'Comparison 2 right value' }), { target: { value: '3' } })
  type('Comparison 3 right value', '["a", "b"]')
  expect(select('Comparison 4 right value format').value).toBe('text')
  type('Comparison 4 right value', '2')
  const values = () => ((stepOf(written(), 'check').condition as { all: { right: { literal: unknown } }[] }).all).map((each) => each.right.literal)
  expect(values()).toEqual([false, 3, ['a', 'b'], '2'])

  choose('Comparison 4 right value format', 'json')
  expect(values()[3]).toBe(2)
  type('Comparison 4 right value', '{"n": 1}')
  expect(values()[3]).toEqual({ n: 1 })

  part('Triggers')
  fireEvent.click(button('Add trigger'))
  fireEvent.click(button('Fill branch'))
  choose('branch reads', 'literal')
  type('branch value', '1')
  expect(written().triggers![0]!.with).toEqual({ branch: { literal: '1' } })
})

test('a step that runs another workflow picks it from the worktree’s others and binds the inputs it declares', async () => {
  await openTriage()
  pick('Plan')
  await addStep('Run a workflow')
  expect(choices('Workflow')).toEqual(['Pick a workflow…', 'Fix (repo)', 'Polish (personal)'])
  expect(inspector().getByText('Pick a workflow to give it its inputs.')).toBeTruthy()
  choose('Workflow', 'fix')
  const inputs = group('Inputs Fix gets')
  expect(inputs.getByText('test *')).toBeTruthy()
  expect(inputs.getByText('It needs a value.')).toBeTruthy()
  expect(inputs.getByText('The failing test.')).toBeTruthy()
  expect(inputs.getByText('Uses its default.')).toBeTruthy()
  fireEvent.click(button('Fill test', inputs))
  expect(choices('test reads', inputs)).toEqual(['A value', 'An input', 'A step’s result'])
  type('test pointer', '/test', inputs)
  let def = written()
  expect(stepOf(def, 'workflow')).toMatchObject({ kind: 'workflow', workflow: 'fix', with: { test: { step: 'plan', pointer: '/test' } } })

  pick('Plan')
  await addStep('For each')
  choose('Workflow', 'polish')
  choose('Workflow', 'fix')
  choose('List step', 'plan')
  type('List pointer', '/tests')
  const each = group('Inputs Fix gets')
  fireEvent.click(button('Fill test', each))
  expect(choices('test reads', each)).toEqual(['A value', 'An input', 'A step’s result', 'The item'])
  choose('test reads', 'item', each)
  type('test pointer', '/name', each)
  const titles = group('Title names')
  type('New name for Title names', 'label', titles)
  fireEvent.click(button('Add', titles))
  choose('label reads', 'item', titles)
  def = written()
  expect(stepOf(def, 'for-each')).toMatchObject({
    workflow: 'fix',
    items: { step: 'plan', pointer: '/tests' },
    with: { test: { item: '/name' } },
    titleWith: { label: { item: '' } },
  })
})

test('a step that runs another workflow can run it in a worktree an earlier step names, or go back to its own', async () => {
  await openTriage()
  pick('Plan')
  await addStep('Run a workflow')
  choose('Workflow', 'fix')
  fireEvent.click(button('Run it in a worktree a step names'))
  expect(stepOf(written(), 'workflow').worktree).toEqual({ step: '', pointer: '/worktreeId' })
  choose('Runs in step', 'plan')
  expect(stepOf(written(), 'workflow').worktree).toEqual({ step: 'plan', pointer: '/worktreeId' })

  fireEvent.click(button('Use the Worktree above'))
  expect(stepOf(written(), 'workflow').worktree).toBeUndefined()
  expect(button('Run it in a worktree a step names')).toBeTruthy()
})

test('an agent step can work in a worktree an earlier step names', async () => {
  await openTriage()
  pick('Plan')
  await addStep('Ask an agent')
  fireEvent.click(button('Run it in a worktree a step names'))
  choose('Runs in step', 'plan')
  expect(stepOf(written(), 'agent').worktree).toEqual({ step: 'plan', pointer: '/worktreeId' })
})

test('outputs, triggers and budgets are edited in the Outline and saved to the file', async () => {
  const fake = await openTriage()
  fireEvent.input(inspector().getByRole('spinbutton', { name: 'Max cost (USD)' }), { target: { value: '1.5' } })
  fireEvent.input(inspector().getByRole('spinbutton', { name: 'Max turns' }), { target: { value: '10' } })
  pick('Plan')
  fireEvent.input(inspector().getByRole('spinbutton', { name: 'Max output tokens' }), { target: { value: '2000' } })
  pick('Check')
  expect(inspector().queryByRole('group', { name: 'Budget' })).toBeNull()

  part('Outputs')
  fireEvent.click(button('Add output'))
  const output = within(inspector().getByRole('region', { name: 'Output output' }))
  commit('Name', 'summary', output)
  const card = within(inspector().getByRole('region', { name: 'Output summary' }))
  type('From pointer', '/summary', card)
  type('Schema', '[1]', card)
  expect(card.getByText(/A schema is a JSON object/)).toBeTruthy()
  type('Schema', '{"type": 5}', card)
  expect(card.getByText('Gouda can’t check results against this schema.')).toBeTruthy()
  type('Schema', '{"type": "string"}', card)
  expect(card.queryByText('Gouda can’t check results against this schema.')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  expect(card.getByRole('textbox', { name: 'Schema' })).toHaveProperty('value', JSON.stringify({ type: 'object' }, null, 2))
  fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
  expect(card.getByRole('textbox', { name: 'Schema' })).toHaveProperty('value', JSON.stringify({ type: 'string' }, null, 2))
  fireEvent.click(card.getByRole('checkbox', { name: 'Required' }))
  expect(screen.getByRole('option', { name: /^Outputs/ }).textContent).toBe('Outputs1')

  part('Triggers')
  fireEvent.click(button('Add trigger'))
  const trigger = within(inspector().getByRole('region', { name: 'Trigger 1' }))
  choose('Event', 'checks-failed', trigger)
  commit(/^Branches/, 'main, release/*', trigger)
  type(/^Id/, 'red', trigger)
  fireEvent.click(button('Fill branch', trigger))
  choose('branch reads', 'event', trigger)
  fireEvent.input(trigger.getByRole('combobox', { name: 'branch pointer' }), { target: { value: '/pr/head' } })

  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(fake.calls.some((call) => call.method === 'PUT' && call.path === `${F}/repo/triage`)).toBe(true))
  const put = fake.calls.find((call) => call.method === 'PUT' && call.path === `${F}/repo/triage`)!
  const saved = parseWorkflowToml((put.body as { text: string }).text, 'triage')
  expect(saved.budget).toEqual({ maxCostUsd: 1.5, maxTurns: 10 })
  expect(stepOf(saved, 'plan').budget).toEqual({ maxOutputTokens: 2000 })
  expect(saved.outputs).toEqual([{ name: 'summary', schema: { type: 'string' }, from: { step: 'plan', pointer: '/summary' }, required: false }])
  expect(saved.triggers).toEqual([{ id: 'red', on: 'checks-failed', branches: ['main', 'release/*'], with: { branch: { event: '/pr/head' } } }])
})

test('a pull request’s trigger narrows by author, draft and label, and a trigger on another event drops them', async () => {
  await openTriage()
  part('Triggers')
  fireEvent.click(button('Add trigger'))
  const card = () => within(inspector().getByRole('region', { name: 'Trigger 1' }))
  commit('Authors', 'octocat, hubot', card())
  choose('Drafts', 'false', card())
  commit('Labels', 'needs-review', card())
  expect(written().triggers).toEqual([{ on: 'pr-opened', authors: ['octocat', 'hubot'], draft: false, labels: ['needs-review'] }])

  choose('Drafts', '', card())
  expect(written().triggers).toEqual([{ on: 'pr-opened', authors: ['octocat', 'hubot'], labels: ['needs-review'] }])
  choose('Event', 'checks-failed', card())
  expect(written().triggers).toEqual([{ on: 'checks-failed', authors: ['octocat', 'hubot'], labels: ['needs-review'] }])
  choose('Event', 'worktree-created', card())
  expect(card().queryByRole('textbox', { name: 'Authors' })).toBeNull()
  expect(written().triggers).toEqual([{ on: 'worktree-created' }])
})

test('a schedule trigger picks its cadence and zone instead of branches, and shows when it next runs', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse('2026-10-10T00:00:00Z'))
  try {
    const fake = await openTriage()
    part('Triggers')
    fireEvent.click(button('Add trigger'))
    const card = () => within(inspector().getByRole('region', { name: 'Trigger 1' }))
    let trigger = card()
    const runs = () => within(trigger.getByRole('list', { name: 'Next three runs' })).getAllByRole('listitem').map((item) => item.textContent)
    commit(/^Branches/, 'main', trigger)
    choose('Event', 'schedule', trigger)
    expect(trigger.queryByRole('textbox', { name: /^Branches/ })).toBeNull()
    expect(select('Repeats', trigger).value).toBe('daily')
    expect(choices('Timezone', trigger)[0]).toBe(`System (${Intl.DateTimeFormat().resolvedOptions().timeZone})`)
    choose('Timezone', 'Pacific/Auckland', trigger)
    expect(runs()).toEqual(['Sun 11 Oct, 09:00', 'Mon 12 Oct, 09:00', 'Tue 13 Oct, 09:00'])

    fireEvent.input(trigger.getByLabelText('Time'), { target: { value: '07:30' } })
    choose('Repeats', 'weekly', trigger)
    choose('Day', 'fri', trigger)
    expect(runs()).toEqual(['Fri 16 Oct, 07:30', 'Fri 23 Oct, 07:30', 'Fri 30 Oct, 07:30'])
    expect(written().triggers).toEqual([{ on: 'schedule', weekly: 'fri 07:30', timezone: 'Pacific/Auckland' }])
    trigger = card()

    choose('Repeats', 'every', trigger)
    fireEvent.input(trigger.getByRole('spinbutton', { name: 'Every' }), { target: { value: '5' } })
    choose('Unit', 'm', trigger)
    expect(trigger.queryByRole('list', { name: 'Next three runs' })).toBeNull()
    expect(trigger.getByText('Shown once the cadence and timezone read.')).toBeTruthy()
    expect(trigger.getByText('From 15 minutes to 7 days.')).toBeTruthy()
    fireEvent.input(trigger.getByRole('spinbutton', { name: 'Every' }), { target: { value: '30' } })
    expect(runs()).toEqual(['Sat 10 Oct, 13:30', 'Sat 10 Oct, 14:00', 'Sat 10 Oct, 14:30'])

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(fake.calls.some((call) => call.method === 'PUT' && call.path === `${F}/repo/triage`)).toBe(true))
    const put = fake.calls.find((call) => call.method === 'PUT' && call.path === `${F}/repo/triage`)!
    expect(parseWorkflowToml((put.body as { text: string }).text, 'triage').triggers).toEqual([{ on: 'schedule', every: '30m', timezone: 'Pacific/Auckland' }])

    choose('Event', 'pr-opened', trigger)
    expect(trigger.getByRole('textbox', { name: /^Branches/ })).toBeTruthy()
    expect(trigger.queryByRole('combobox', { name: 'Timezone' })).toBeNull()
    expect(written().triggers).toEqual([{ on: 'pr-opened' }])
  } finally {
    vi.useRealTimers()
  }
})

test('a schedule’s next runs count from when the project switched it on, and one without an id offers to add one', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse('2026-10-10T00:00:00Z'))
  try {
    const fake = await openTriage(`${TRIAGE}
[[triggers]]
id = "nightly"
on = "schedule"
every = "30m"
timezone = "Pacific/Auckland"

[[triggers]]
on = "schedule"
daily = "09:00"
`)
    fake.routes['/v1/worktrees/w1/workflow-triggers'] = {
      paused: false,
      triggers: [{
        workflowId: 'repo:triage', triggerId: 'nightly', on: 'schedule', branches: [], enabled: true, problem: null,
        schedule: { cadence: 'Every 30 minutes', timezone: 'Pacific/Auckland', nextDueAt: null, last: null, onDefaultBranch: true, defaultBranch: 'main', anchorAt: Date.parse('2026-10-09T23:47:00Z') },
      }],
    } satisfies WorkflowTriggers
    part('Triggers')
    const card = (n: number) => within(inspector().getByRole('region', { name: `Trigger ${n}` }))
    const runs = (n: number) => within(card(n).getByRole('list', { name: 'Next three runs' })).getAllByRole('listitem').map((item) => item.textContent)
    await waitFor(() => expect(runs(1)).toEqual(['Sat 10 Oct, 13:17', 'Sat 10 Oct, 13:47', 'Sat 10 Oct, 14:17']))
    const hint = 'Give this schedule an id so edits keep its switch and history'
    expect(card(1).queryByText(hint)).toBeNull()

    expect(card(2).getByText(hint)).toBeTruthy()
    fireEvent.click(button('Add id', card(2)))
    expect(written().triggers![1]).toEqual({ id: 'triage-daily', on: 'schedule', daily: '09:00' })
    expect(card(2).queryByText(hint)).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

test('Check a policy picks from Gouda’s policies', async () => {
  await openTriage()
  await addStep('Check a policy')
  expect(choices('Policy')).toEqual(['Pick one…', 'Checks are green'])
  choose('Policy', 'checks-green')
  expect(stepOf(written(), 'gate-policy').policy).toBe('checks-green')
})

test('Check a policy waits by default, and unticking it writes wait = false while ticking it again leaves it out', async () => {
  await openTriage()
  await addStep('Check a policy')
  const wait = screen.getByRole('checkbox', { name: 'Wait for running checks' })
  expect(wait).toHaveProperty('checked', true)
  expect(screen.getByRole('spinbutton', { name: 'Wait limit (minutes)' })).toHaveProperty('placeholder', '60')
  fireEvent.click(wait)
  expect(stepOf(written(), 'gate-policy').wait).toBe(false)
  fireEvent.click(screen.getByRole('checkbox', { name: 'Wait for running checks' }))
  expect(stepOf(written(), 'gate-policy').wait).toBeUndefined()
})
