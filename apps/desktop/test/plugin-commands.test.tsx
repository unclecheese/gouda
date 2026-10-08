import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { LoadedWorkflow, WorkflowListing, WorkflowRunDetail } from '@gouda/plugin-workflows/contract.ts'
import { forgetRuns } from '@gouda/plugin-workflows/client/view-state.ts'
import { mountShell } from './editor-support.tsx'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  forgetRuns()
})
afterEach(cleanup)

const ready = () => waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())

async function palette() {
  await ready()
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  return screen.findByRole('dialog', { name: 'Command palette' })
}

const input = () => screen.getByRole('combobox', { name: 'Command' })
const rows = () => within(screen.getByRole('listbox', { name: 'Commands' })).queryAllByRole('option')
const titles = () => rows().map((row) => row.querySelector('.g-palette-title')!.textContent)
const results = () => within(screen.getByRole('listbox', { name: 'Results' })).queryAllByRole('option')
const resultTitles = () => results().map((row) => row.querySelector('.g-palette-title')!.textContent)
const type = (text: string) => fireEvent.input(input(), { target: { value: text } })
const key = (name: string) => fireEvent.keyDown(input(), { key: name })
const closed = () => expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()
const shownTool = () => document.querySelector('.tool[aria-pressed="true"]')?.getAttribute('title')

/** Opens the palette, types `query` and runs the first entry. */
async function run(query: string) {
  await palette()
  type(query)
  key('Enter')
}

const workflow = (file: string, name: string, extra: Partial<LoadedWorkflow> = {}): LoadedWorkflow => ({
  id: `repo:${file}`, layer: 'repo', file, formatVersion: 1, name, steps: [{ id: 's0', name: 'Step 0', kind: 'agent' }], ...extra,
})

const catalogue: WorkflowListing = {
  workflows: [workflow('review', 'Review a PR'), workflow('tidy', 'Tidy up', { inputs: [{ name: 'scope', label: 'Scope', required: true }] })],
  errors: [{ id: 'repo:loop', layer: 'repo', file: 'loop', message: "workflow 'loop' has a cycle" }],
}

const workflowRoutes = {
  '/v1/worktrees/w1/workflows': catalogue,
  '/v1/workflow-runs?limit=10': [],
  '/v1/workflow-runs/worktrees': [],
  '/v1/workflows/catalog': { kinds: [] },
}

test('Start workflow… lists the worktree’s workflows, and one that can’t be read shows why and can’t be picked', async () => {
  const fake = mountShell(workflowRoutes, { app: true })
  await run('start workflow')
  await waitFor(() => expect(resultTitles()).toEqual(['Review a PR', 'Tidy up', 'loop']))
  expect(input().getAttribute('placeholder')).toBe('Start workflow…')
  const broken = results()[2]!
  expect(broken.getAttribute('aria-disabled')).toBe('true')
  expect(broken.querySelector('.g-badge')!.textContent).toBe("Can't read")
  fireEvent.click(broken)
  fireEvent.mouseMove(broken)
  key('Enter')
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeTruthy()
  type('tidy')
  await waitFor(() => expect(resultTitles()).toEqual(['Tidy up']))
  expect(fake.calls.filter((call) => call.path === '/v1/worktrees/w1/workflows')).toHaveLength(1)
})

test('picking a workflow opens its start dialog, and running it shows the run in the Workflows tool', async () => {
  const detail = { id: 'r1', worktreeId: 'w1', name: 'Tidy up', status: 'running', createdAt: 0 } as unknown as WorkflowRunDetail
  const fake = mountShell({ ...workflowRoutes, 'POST /v1/worktrees/w1/workflow-runs': detail }, { app: true })
  await run('start workflow')
  await waitFor(() => expect(resultTitles()).toContain('Tidy up'))
  fireEvent.click(results()[1]!)
  await waitFor(closed)
  const dialog = await screen.findByRole('dialog', { name: 'Run Tidy up' })
  fireEvent.input(within(dialog).getByRole('textbox', { name: 'Scope' }), { target: { value: 'src' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Run' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/workflow-runs', body: { workflowId: 'repo:tidy', inputs: { scope: 'src' } } }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Run Tidy up' })).toBeNull())
  expect(shownTool()).toBe('Workflows')
})
