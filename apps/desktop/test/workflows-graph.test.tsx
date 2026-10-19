import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { WorkflowCatalog, WorkflowCheck, WorkflowDef, WorkflowSource } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { parseWorkflowToml } from '@gouda/plugin-workflows/toml.ts'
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

[[steps]]
id = "plan"
name = "Plan"
prompt = "Plan it"

[[steps]]
id = "build"
name = "Build"

[[steps]]
id = "lint"
name = "Lint"
kind = "terminal:command"
after = ["plan"]

[steps.with]
command = "pnpm lint"

[[steps]]
id = "route"
name = "Route"
kind = "decide"
prompt = "Ship or fix?"
after = ["build", "lint"]

[steps.branches]
ship = "ship"
fix = "fix"

[[steps]]
id = "ship"
name = "Ship"
after = ["route"]

[[steps]]
id = "fix"
name = "Fix"
after = ["route"]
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
      defaultTimeoutMs: 120_000,
      fields: [{ id: 'command', label: 'Command', type: 'textarea', required: true, templates: true }],
      output: { description: 'What it printed.' },
    },
  }],
}

const check = (body: { text: string }): WorkflowCheck => ({ definition: parseWorkflowToml(body.text, 'ship'), problems: [], toml: body.text })

const listing = (text: string) => ({ workflows: [{ ...parseWorkflowToml(text, 'ship'), id: 'repo:ship', layer: 'repo', file: 'ship' }], errors: [] })

/** Mounts the shell, opens ship.toml in the editor and shows its Graph. */
async function openGraph() {
  mountShell({
    '/v1/worktrees/w1/workflows': listing(SHIP),
    '/v1/workflow-runs?limit=10': [],
    '/v1/workflow-runs/worktrees': [],
    '/v1/workflows/catalog': catalog,
    [`${F}/repo/ship`]: source(SHIP),
    [`${F}/repo/ship/draft`]: null,
    [`POST ${F}/repo/ship/validate`]: check,
  })
  fireEvent.click((await screen.findAllByTitle('Flows')).find((el) => el.classList.contains('section-item'))!)
  const row = await waitFor(() => screen.getAllByRole('listitem').find((item) => item.textContent?.includes('Ship it'))!)
  fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
  await screen.findByRole('listbox', { name: 'Steps' })
  fireEvent.click(tab('Graph'))
  return screen.getByRole('listbox', { name: 'Workflow graph' })
}

const tab = (name: string) => screen.getByRole('tab', { name })
const graph = () => within(screen.getByRole('listbox', { name: 'Workflow graph' }))
const node = (name: string) => graph().getByRole('option', { name })
const selectedNodes = () => graph().getAllByRole('option').filter((each) => each.getAttribute('aria-selected') === 'true').map((each) => each.getAttribute('aria-label'))
const inspector = () => within(screen.getByRole('region', { name: 'Inspector' }))
const outlineRow = (name: string) => within(screen.getByRole('listbox', { name: 'Steps' })).getByRole('option', { name: new RegExp(`^${name}`) })
const wires = () => [...document.querySelectorAll('.workflow-graph-wire')].map((wire) => wire.getAttribute('data-edge'))
const labels = () => [...document.querySelectorAll('.workflow-graph-label')].map((label) => label.textContent)

/** The definition the editor now holds, read back from the TOML the graph's edits wrote. */
function written(): WorkflowDef {
  fireEvent.click(tab('Code'))
  const text = codeEditor(document, 'Workflow TOML').text()
  fireEvent.click(tab('Graph'))
  return parseWorkflowToml(text, 'ship')
}

test('the Graph draws each step, a wire for everything it waits on, and its branches by verdict', async () => {
  await openGraph()
  expect(graph().getAllByRole('option').map((each) => each.getAttribute('aria-label'))).toEqual(['Plan', 'Build', 'Lint', 'Route', 'Ship', 'Fix'])
  expect(node('Lint').textContent).toContain('Run a command')
  expect(wires()).toEqual(['plan→build', 'plan→lint', 'build→route', 'lint→route', 'route→ship', 'route→fix'])
  expect(labels()).toEqual(['ship', 'fix'])
  expect(node('Route').querySelector('title')!.textContent).toBe('Route waits on 2 steps')
})

test('a step clicked in the Graph is the one the inspector edits and the Outline selects, and back', async () => {
  await openGraph()
  expect(selectedNodes()).toEqual([])
  expect(inspector().getByRole('textbox', { name: 'Name' })).toHaveProperty('value', 'Ship it')

  fireEvent.click(node('Build'))
  expect(selectedNodes()).toEqual(['Build'])
  expect(inspector().getByRole('textbox', { name: /^Id/ })).toHaveProperty('value', 'build')
  fireEvent.input(inspector().getByRole('textbox', { name: 'Name' }), { target: { value: 'Compile' } })
  expect(selectedNodes()).toEqual(['Compile'])

  expect(screen.queryByRole('navigation', { name: 'Outline' })).toBeNull()
  fireEvent.click(tab('Outline'))
  expect(screen.queryByRole('listbox', { name: 'Workflow graph' })).toBeNull()
  expect(outlineRow('Compile').getAttribute('aria-selected')).toBe('true')
  fireEvent.click(outlineRow('Lint'))
  fireEvent.click(tab('Graph'))
  expect(selectedNodes()).toEqual(['Lint'])
  expect(document.querySelectorAll('.workflow-graph-wire-near')).toHaveLength(2)

  fireEvent.keyDown(node('Ship'), { key: 'Enter' })
  expect(selectedNodes()).toEqual(['Ship'])
  fireEvent.click(document.querySelector('.workflow-graph-canvas')!)
  expect(selectedNodes()).toEqual([])
  expect(inspector().getByRole('textbox', { name: 'Name' })).toHaveProperty('value', 'Ship it')
})

test('Add after on the selected step adds one waiting on it alone, through the same rules as the Outline', async () => {
  await openGraph()
  expect(graph().queryByRole('button', { name: /^Add step after/ })).toBeNull()
  fireEvent.click(node('Plan'))
  expect(inspector().getByText('The step stops once it has run this long. Empty for no limit.')).toBeTruthy()
  fireEvent.click(graph().getByRole('button', { name: 'Add step after Plan' }))
  fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Run a command' }))
  expect(screen.queryByRole('menu')).toBeNull()
  expect(selectedNodes()).toEqual(['Run a command'])
  expect(inspector().getByRole('textbox', { name: 'Command' })).toBeTruthy()
  expect(inspector().getByText('The step stops once it has run this long. Defaults to 2 minutes.')).toBeTruthy()
  expect(inspector().getByPlaceholderText('2')).toBeTruthy()
  expect(wires()).toContain('plan→command')

  let def = written()
  expect(def.steps.map((step) => step.id)).toEqual(['plan', 'command', 'build', 'lint', 'route', 'ship', 'fix'])
  expect(def.steps[1]).toEqual({ id: 'command', name: 'Run a command', kind: 'terminal:command', after: ['plan'] })
  expect(def.steps[2]!.after).toEqual(['plan'])

  fireEvent.click(document.querySelector('.workflow-graph-canvas')!)
  fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
  fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Ask an agent' }))
  def = written()
  expect(def.steps.at(-1)).toEqual({ id: 'agent', name: 'Ask an agent', kind: 'agent', after: [] })
  expect(selectedNodes()).toEqual(['Ask an agent'])

  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  expect(graph().queryByRole('option', { name: 'Ask an agent' })).toBeNull()
})
