import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { SaveWorkflowDraft, StepField, WorkflowCatalog, WorkflowCheck, WorkflowDef, WorkflowSource } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { BUILTIN_STEP_DESCRIPTIONS, readStepField } from '@gouda/plugin-workflows/step-fields.ts'
import { parseWorkflowToml, writeWorkflowToml } from '@gouda/plugin-workflows/toml.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { mountShell } from './editor-support.tsx'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetRuns()
})
afterEach(cleanup)

const F = '/v1/worktrees/w1/workflow-files'

const SHIP = `format_version = 1
name = "Ship it"

[[inputs]]
name = "issue"

[[steps]]
id = "plan"
name = "Plan"
prompt = "Plan \${inputs.issue}"

[[steps]]
id = "build"
name = "Build"

[[steps]]
id = "test"
name = "Test"
kind = "terminal:command"

[steps.with]
command = "pnpm test"
`

const source = (text: string): WorkflowSource => ({
  id: 'repo:ship',
  layer: 'repo',
  file: 'ship',
  path: '/code/alpha/.gouda/workflows/ship.toml',
  text,
  hash: `hash of ${text}`,
  definition: parseWorkflowToml(text, 'ship'),
  problems: [],
})

const catalog: WorkflowCatalog = {
  kinds: [{
    id: 'terminal:command',
    pluginId: 'terminal',
    describe: {
      label: 'Run a command',
      description: 'Run a shell command in the worktree.',
      icon: 'terminal',
      fields: [
        { id: 'command', label: 'Command', type: 'textarea', required: true, templates: true },
        { id: 'allowFailure', label: 'Allow failure', type: 'boolean' },
      ],
      output: { description: 'What it printed.' },
    },
  }],
}

const check = (body: { text: string }): WorkflowCheck => {
  try {
    return { definition: parseWorkflowToml(body.text, 'ship'), problems: [], toml: body.text }
  } catch (error) {
    return { definition: null, problems: [(error as Error).message], toml: null }
  }
}

const listing = (text: string) => ({ workflows: [{ ...parseWorkflowToml(text, 'ship'), id: 'repo:ship', layer: 'repo', file: 'ship' }], errors: [] })

/** Mounts the shell and opens ship.toml, holding `text`, in the editor's Outline. */
async function openShip(text = SHIP, extra: Record<string, unknown> = {}) {
  const fake = mountShell({
    '/v1/worktrees/w1/workflows': listing(text),
    '/v1/workflow-runs?limit=10': [],
    '/v1/workflow-runs/worktrees': [],
    '/v1/workflows/catalog': catalog,
    [`${F}/repo/ship`]: source(text),
    [`${F}/repo/ship/draft`]: null,
    [`POST ${F}/repo/ship/validate`]: check,
    [`PUT ${F}/repo/ship`]: (body: { text: string }) => source(body.text),
    ...extra,
  })
  fireEvent.click((await screen.findAllByTitle('Flows')).find((el) => el.classList.contains('section-item'))!)
  const row = await waitFor(() => screen.getAllByRole('listitem').find((item) => item.textContent?.includes('Ship it'))!)
  fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
  await screen.findByRole('listbox', { name: 'Steps' })
  return fake
}

const steps = () => within(screen.getByRole('listbox', { name: 'Steps' }))
const stepNames = () => steps().getAllByRole('option').map((row) => row.querySelector('.workflow-outline-row-name')!.textContent)
const pick = (name: string) => fireEvent.click(steps().getByRole('option', { name: new RegExp(`^${name}`) }))
const inspector = () => within(screen.getByRole('region', { name: 'Inspector' }))
const field = (name: string | RegExp) => inspector().getByRole('textbox', { name }) as HTMLInputElement
const chips = (group: string) => [...inspector().getByRole('group', { name: group }).querySelectorAll('.g-chip-text')].map((chip) => chip.textContent)
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const tab = (name: string) => screen.getByRole('tab', { name })

/** The definition the editor now holds, read back from the TOML the Outline wrote. */
function written(): WorkflowDef {
  fireEvent.click(tab('Code'))
  const text = codeEditor(document, 'Workflow TOML').text()
  fireEvent.click(tab('Outline'))
  return parseWorkflowToml(text, 'ship')
}
const stepOf = (def: WorkflowDef, id: string) => def.steps.find((step) => step.id === id)!

test('the Outline lists settings, inputs and steps, and the inspector edits whichever is selected', async () => {
  await openShip()
  const parts = within(screen.getByRole('listbox', { name: 'Workflow parts' })).getAllByRole('option')
  expect(parts.map((row) => row.textContent)).toEqual(['Settings', 'Inputs1', 'Outputs0', 'Triggers0'])
  expect(stepNames()).toEqual(['Plan', 'Build', 'Test'])
  expect(steps().getByRole('option', { name: /^Test/ }).textContent).toContain('Run a command')
  expect(parts[0]!.getAttribute('aria-selected')).toBe('true')

  fireEvent.input(field('Name'), { target: { value: 'Ship it twice' } })
  expect(document.querySelector('.workflow-editor-name')!.textContent).toBe('Ship it twice')
  fireEvent.input(inspector().getByRole('spinbutton', { name: /^Max concurrency/ }), { target: { value: '2' } })

  pick('Plan')
  expect(steps().getByRole('option', { name: /^Plan/ }).getAttribute('aria-selected')).toBe('true')
  expect(field('Prompt').value).toBe('Plan ${inputs.issue}')
  expect(chips('Insert into Prompt')).toEqual(['${inputs.issue}'])

  pick('Build')
  expect(chips('Insert into Prompt')).toEqual(['${inputs.issue}', '${steps.plan.output}'])
  fireEvent.click(inspector().getByRole('button', { name: '${steps.plan.output}' }))
  expect(field('Prompt').value).toBe('${steps.plan.output}')
  fireEvent.change(inspector().getByRole('combobox', { name: /^Earlier results/ }), { target: { value: 'template' } })

  pick('Test')
  expect(inspector().getByText('Run a command')).toBeTruthy()
  expect(field('Command').value).toBe('pnpm test')
  expect(chips('Insert into Command')).toEqual(['${inputs.issue}', '${steps.plan.output}', '${steps.build.output}'])
  fireEvent.click(inspector().getByRole('checkbox', { name: 'Allow failure' }))
  fireEvent.input(inspector().getByRole('spinbutton', { name: /^Timeout/ }), { target: { value: '5' } })

  const def = written()
  expect(def).toMatchObject({ name: 'Ship it twice', maxConcurrency: 2 })
  expect(stepOf(def, 'build')).toMatchObject({ prompt: '${steps.plan.output}', inputs: 'template' })
  expect(stepOf(def, 'test')).toMatchObject({ timeoutMs: 300_000, with: { command: 'pnpm test', allowFailure: true } })
  expect(document.querySelector('.workflow-editor-head .g-badge')!.textContent).toBe('Unsaved changes')

  fireEvent.click(button('Undo'))
  fireEvent.click(button('Undo'))
  expect(stepOf(written(), 'test')).toEqual({ id: 'test', name: 'Test', kind: 'terminal:command', with: { command: 'pnpm test' } })
  expect(inspector().getByRole('checkbox', { name: 'Allow failure' })).toHaveProperty('checked', false)
})

test('Add step offers each kind by group and adds it after the selection, waiting on it; Remove never bridges; steps move', async () => {
  await openShip()
  pick('Plan')
  fireEvent.click(button('Add step'))
  const menu = await screen.findByRole('menu')
  expect([...menu.querySelectorAll('.g-label')].map((label) => label.textContent)).toEqual(['Ask Claude', 'Flow', 'Terminal'])
  expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
    'Ask an agent', 'Ask AI to decide', 'Fix the checks',
    'Wait for a person', 'Check a policy', 'If / otherwise', 'Run a workflow', 'For each',
    'Run a command',
  ])
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Run a command' }))
  expect(screen.queryByRole('menu')).toBeNull()
  expect(stepNames()).toEqual(['Plan', 'Run a command', 'Build', 'Test'])
  expect(steps().getByRole('option', { name: /^Run a command/ }).getAttribute('aria-selected')).toBe('true')
  expect(chips('Waits on')).toEqual(['Plan'])
  let def = written()
  expect(stepOf(def, 'command')).toEqual({ id: 'command', name: 'Run a command', kind: 'terminal:command', after: ['plan'] })
  expect(stepOf(def, 'build').after).toEqual(['plan'])

  pick('Build')
  fireEvent.click(button('Remove step'))
  expect(stepNames()).toEqual(['Plan', 'Run a command', 'Test'])
  def = written()
  expect(stepOf(def, 'test').after).toEqual([])
  expect(within(screen.getByRole('listbox', { name: 'Workflow parts' })).getByRole('option', { name: 'Settings' }).getAttribute('aria-selected')).toBe('true')

  pick('Test')
  fireEvent.click(button('Move step up'))
  expect(stepNames()).toEqual(['Plan', 'Test', 'Run a command'])
  def = written()
  expect(stepOf(def, 'test').after).toEqual([])
  expect(stepOf(def, 'command').after).toEqual(['plan'])
  expect(button('Move step up').disabled).toBe(false)
  fireEvent.click(button('Move step up'))
  expect(button('Move step up').disabled).toBe(true)
})

test('every built-in and plugin kind’s fields are editable from what the catalogue says', async () => {
  const fix = parseWorkflowToml('format_version = 1\nname = "Fix"\n[[steps]]\nid = "fix"\nname = "Fix"\n', 'fix')
  await openShip(SHIP, { '/v1/worktrees/w1/workflows': { workflows: [...listing(SHIP).workflows, { ...fix, id: 'repo:fix', layer: 'repo', file: 'fix' }], errors: [] } })
  const kinds = [...Object.entries(BUILTIN_STEP_DESCRIPTIONS).map(([id, describe]) => ({ id, describe })), ...catalog.kinds]
  const expected: Array<{ id: string; kind: string; field: string; value: unknown }> = []
  for (const kind of kinds) {
    fireEvent.click(button('Add step'))
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: kind.describe.label }))
    const selected = steps().getAllByRole('option').find((row) => row.getAttribute('aria-selected') === 'true')!
    pick(selected.querySelector('.workflow-outline-row-name')!.textContent!)
    const id = written().steps.at(-1)!.id
    for (const each of kind.describe.fields as StepField[]) {
      const set = (value: unknown) => expected.push({ id, kind: kind.id, field: each.id, value })
      if (each.type === 'boolean') {
        fireEvent.click(inspector().getByRole('checkbox', { name: each.label }))
        set(each.default !== true)
      } else if (each.type === 'number') {
        fireEvent.input(inspector().getByRole('spinbutton', { name: each.label }), { target: { value: String(each.min ?? 2) } })
        set(each.min ?? 2)
      } else if (each.id === 'policy' || each.id === 'workflow') {
        const value = each.id === 'policy' ? 'checks-green' : 'fix'
        fireEvent.change(inspector().getByRole('combobox', { name: each.label }), { target: { value } })
        set(value)
      } else if (each.type === 'select' && each.options?.length) {
        fireEvent.change(inspector().getByRole('combobox', { name: each.label }), { target: { value: each.options.at(-1)!.value } })
        set(each.options.at(-1)!.value)
      } else if (each.id === 'schema') {
        fireEvent.input(field(each.label), { target: { value: '{ "type": "object" }' } })
        set({ type: 'object' })
      } else {
        fireEvent.input(field(each.label), { target: { value: `${each.id} value` } })
        set(`${each.id} value`)
      }
    }
  }
  const def = written()
  expect(expected.map((each) => readStepField(stepOf(def, each.id), each.kind, each.field))).toEqual(expected.map((each) => each.value))
  expect(def.steps.slice(3).map((step) => step.kind)).toEqual(kinds.map((kind) => kind.id))
})

test('waits on only offers steps that wouldn’t close a loop, and a new id carries its references along', async () => {
  await openShip()
  pick('Plan')
  expect(chips('Waits on')).toEqual([])
  expect(inspector().queryByRole('combobox', { name: 'Also wait on' })).toBeNull()

  pick('Test')
  expect(chips('Waits on')).toEqual(['Build'])
  const also = inspector().getByRole('combobox', { name: 'Also wait on' }) as HTMLSelectElement
  expect([...also.options].map((option) => option.textContent)).toEqual(['Also wait on…', 'Plan'])
  fireEvent.change(also, { target: { value: 'plan' } })
  expect(chips('Waits on')).toEqual(['Build', 'Plan'])
  fireEvent.click(inspector().getByRole('button', { name: 'Stop waiting on Build' }))
  expect(chips('Waits on')).toEqual(['Plan'])

  pick('Plan')
  fireEvent.change(field(/^Id/), { target: { value: 'build' } })
  expect(inspector().getByText('Another step’s id is build.')).toBeTruthy()
  fireEvent.change(field(/^Id/), { target: { value: 'outline' } })
  expect(steps().getByRole('option', { name: /^Plan/ }).getAttribute('aria-selected')).toBe('true')
  const def = written()
  expect(def.steps.map((step) => step.id)).toEqual(['outline', 'build', 'test'])
  expect(stepOf(def, 'test').after).toEqual(['outline'])
})

test('inputs are added and edited by name, type, choices, default, required and where they run from, and a rename carries prompts along', async () => {
  await openShip()
  fireEvent.click(screen.getByRole('option', { name: /^Inputs/ }))
  fireEvent.click(button('Add input'))
  const card = within(screen.getByRole('region', { name: 'Input input' }))
  fireEvent.change(card.getByRole('combobox', { name: 'Type' }), { target: { value: 'number' } })
  fireEvent.change(card.getByRole('textbox', { name: /^Choices/ }), { target: { value: '1, 2, x' } })
  fireEvent.change(card.getByRole('combobox', { name: 'Default' }), { target: { value: '2' } })
  fireEvent.click(card.getByRole('checkbox', { name: 'Required' }))
  fireEvent.input(card.getByRole('textbox', { name: 'Label' }), { target: { value: 'Attempts' } })

  const issue = within(screen.getByRole('region', { name: 'Input issue' }))
  fireEvent.change(issue.getByRole('combobox', { name: /^Run from/ }), { target: { value: 'issue' } })
  fireEvent.change(issue.getByRole('textbox', { name: 'Name' }), { target: { value: 'ticket' } })

  const def = written()
  expect(def.inputs).toEqual([
    { name: 'ticket', for: 'issue' },
    { name: 'input', label: 'Attempts', schema: { type: 'number', enum: [1, 2] }, default: 2, required: true },
  ])
  expect(stepOf(def, 'plan').prompt).toBe('Plan ${inputs.ticket}')
  expect(screen.getByRole('option', { name: /^Inputs/ }).textContent).toBe('Inputs2')
})

test('the first save of Outline edits to a file with comments warns they’ll go, once', async () => {
  const commented = SHIP.replace('[[inputs]]', '# What to ship.\n[[inputs]]')
  const fake = await openShip(commented)
  const puts = () => fake.calls.filter((call) => call.method === 'PUT' && call.path === `${F}/repo/ship`)

  fireEvent.input(field('Name'), { target: { value: 'Ship it now' } })
  fireEvent.click(button('Save'))
  expect(await screen.findByText('Saving drops the file’s comments')).toBeTruthy()
  fireEvent.click(button('Cancel'))
  expect(puts()).toEqual([])

  fireEvent.click(button('Save'))
  fireEvent.click(await screen.findByRole('button', { name: 'Save without them' }))
  await waitFor(() => expect(puts()).toHaveLength(1))
  expect(screen.queryByText('Saving drops the file’s comments')).toBeNull()

  await waitFor(() => expect(button('Save').disabled).toBe(true))
  fireEvent.input(field('Name'), { target: { value: 'Ship it later' } })
  fireEvent.click(button('Save'))
  await waitFor(() => expect(puts()).toHaveLength(2))
  expect(screen.queryByText('Saving drops the file’s comments')).toBeNull()
})

test('Keep mine warns that merging drops the file’s comments before it saves', async () => {
  const theirs = SHIP.replace('[[inputs]]', '# What to ship.\n[[inputs]]').replace('name = "Build"', 'name = "Build it"')
  const mine = writeWorkflowToml({ ...parseWorkflowToml(SHIP, 'ship'), name: 'Ship it now' })
  const draft = { baseHash: 'hash of an older file', base: parseWorkflowToml(SHIP, 'ship'), definition: parseWorkflowToml(mine, 'ship'), text: mine, applied: mine, updatedAt: 1 }
  const validate = (body: { text?: string; definition?: WorkflowDef }) => (body.definition ? { definition: body.definition, problems: [], toml: writeWorkflowToml(body.definition) } : check({ text: body.text! }))
  const fake = await openShip(theirs, { [`${F}/repo/ship/draft`]: draft, [`POST ${F}/repo/ship/validate`]: validate })
  const puts = () => fake.calls.filter((call) => call.method === 'PUT' && call.path === `${F}/repo/ship`)
  expect(await screen.findByText('The file changed on disk')).toBeTruthy()

  fireEvent.click(button('Keep mine'))
  expect(await screen.findByText('Saving drops the file’s comments')).toBeTruthy()
  expect(puts()).toEqual([])
  fireEvent.click(await screen.findByRole('button', { name: 'Save without them' }))
  await waitFor(() => expect(puts()).toHaveLength(1))
  expect(parseWorkflowToml((puts()[0]!.body as { text: string }).text, 'ship')).toMatchObject({ name: 'Ship it now', steps: expect.arrayContaining([expect.objectContaining({ name: 'Build it' })]) })
})

test('saying the comments can go is kept with the draft, so the file doesn’t ask again when it opens', async () => {
  const commented = SHIP.replace('[[inputs]]', '# What to ship.\n[[inputs]]')
  const changed = new ApiError(409, 'workflow_changed', 'Changed.', { current: source(SHIP) })
  const fake = await openShip(commented, { [`PUT ${F}/repo/ship`]: changed })
  fireEvent.input(field('Name'), { target: { value: 'Ship it now' } })
  fireEvent.click(button('Save'))
  fireEvent.click(await screen.findByRole('button', { name: 'Save without them' }))
  const drafts = () => fake.calls.filter((call) => call.method === 'PUT' && call.path === `${F}/repo/ship/draft`).map((call) => call.body as SaveWorkflowDraft)
  await waitFor(() => expect(drafts().at(-1)).toMatchObject({ commentsAllowed: true, baseHash: `hash of ${commented}` }))
  const kept = drafts().at(-1)!
  cleanup()

  const again = await openShip(commented, { [`${F}/repo/ship/draft`]: { ...kept, updatedAt: 1 } })
  await waitFor(() => expect(field('Name').value).toBe('Ship it now'))
  fireEvent.click(button('Save'))
  await waitFor(() => expect(again.calls.filter((call) => call.method === 'PUT' && call.path === `${F}/repo/ship`)).toHaveLength(1))
  expect(screen.queryByText('Saving drops the file’s comments')).toBeNull()
})

test('problems with a place show on their field and mark their row, and the rest stay in the Problems fold', async () => {
  const problems = ["step 'test' needs command", "step 'build' waits on unknown step 'gone'", "input 'issue' default must be a string", 'max_concurrency must be an integer from 1 to 4']
  const placed = [
    { message: problems[0]!, at: { step: 'test', field: 'command' } },
    { message: problems[1]!, at: { step: 'build', field: 'after' } },
    { message: problems[2]!, at: { input: 0 } },
    { message: 'a step that is gone', at: { step: 'gone' } },
  ]
  await openShip(SHIP, { [`${F}/repo/ship`]: { ...source(SHIP), problems: [...problems, 'a step that is gone'], placed } })
  const folded = () => [...document.querySelectorAll('.workflow-editor-problem-list li')].map((item) => item.textContent)
  const marked = (row: HTMLElement) => row.querySelector('.workflow-outline-row-problem')?.getAttribute('title') ?? null

  await waitFor(() => expect(folded()).toEqual(['max_concurrency must be an integer from 1 to 4', 'a step that is gone']))
  expect(marked(steps().getByRole('option', { name: /^Test/ }))).toBe(problems[0])
  expect(marked(steps().getByRole('option', { name: /^Plan/ }))).toBeNull()
  expect(marked(screen.getByRole('option', { name: /^Inputs/ }))).toBe(problems[2])

  pick('Test')
  expect(inspector().getByRole('textbox', { name: 'Command' }).closest('.g-field')!.querySelector('.g-field-error')!.textContent).toBe(problems[0])
  pick('Build')
  expect(inspector().getByRole('group', { name: 'Waits on' }).closest('.g-field')!.querySelector('.g-field-error')!.textContent).toBe(problems[1])
  fireEvent.click(screen.getByRole('option', { name: /^Inputs/ }))
  expect(within(inspector().getByRole('list', { name: 'Problems here' })).getByText(problems[2]!)).toBeTruthy()

  fireEvent.click(tab('Code'))
  expect(folded()).toEqual([...problems, 'a step that is gone'])
})

test('the Outline waits for TOML the Code view hasn’t applied', async () => {
  await openShip()
  fireEvent.click(tab('Code'))
  const edited = SHIP.replace('name = "Ship it"', 'name = "Ship it soon"')
  await waitFor(() => codeEditor(document, 'Workflow TOML').setText(edited))
  fireEvent.click(tab('Outline'))
  expect(screen.getByText('The Code view has changes that aren’t applied')).toBeTruthy()
  expect((document.querySelector('.workflow-panes') as HTMLFieldSetElement).disabled).toBe(true)
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Apply' }))
  await waitFor(() => expect(screen.queryByText('The Code view has changes that aren’t applied')).toBeNull())
  expect(field('Name').value).toBe('Ship it soon')
})
