import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { Note } from '@gouda/plugin-notes/contract/notes.ts'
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

const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id, worktreeId: 'w1', title: `Session ${id}`, harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null, ...extra,
})

test('Send context sends the selected sections to the current session and says so', async () => {
  const sessions = [session('s1', { order: 0 }), session('s2', { order: 1 })]
  const fake = mountShell({ '/v1/sessions': sessions, '/v1/sessions/s1/events': [], '/v1/sessions/s2/events': [], 'POST /v1/sessions/s2/context': { queued: true, sections: {} } }, { app: true })
  await run('send context')
  await waitFor(closed)
  expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([{ method: 'POST', path: '/v1/sessions/s2/context', body: undefined }])
  expect(await screen.findByText('Queued. It goes to Claude when it is free.')).toBeTruthy()
})

test('Send context is hidden with no session, and a refused send keeps the palette open with why', async () => {
  mountShell({}, { app: true })
  await palette()
  expect(titles()).not.toContain('Send context')
  expect(titles()).toContain('Open Context')
  cleanup()
  mountShell({ '/v1/sessions': [session('s1')], '/v1/sessions/s1/events': [], 'POST /v1/sessions/s1/context': new Error('Nothing selected.') }, { app: true })
  await run('send context')
  expect((await screen.findByRole('alert')).textContent).toBe('Nothing selected.')
  expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeTruthy()
})

test('Open Context shows the Context tool, with its shortcut', async () => {
  mountShell({ '/v1/worktrees/w1/context': { sections: [], block: '' } }, { app: true })
  await palette()
  type('open context')
  expect(rows()[0]!.querySelector('.g-kbd')!.textContent).toBe('⌘⇧X')
  key('Enter')
  await waitFor(closed)
  await waitFor(() => expect(shownTool()).toBe('Context'))
})

const untitled: Note = {
  slug: 'untitled', title: 'Untitled', body: '', author: 'user', kind: 'scratch', originSessionId: null, originWorktreeId: 'w1', included: true, createdAt: 0,
}
const noteRoutes = { 'POST /v1/worktrees/w1/notes': { slug: 'untitled' }, '/v1/worktrees/w1/notes/untitled': untitled }
const titleField = () => screen.findByLabelText<HTMLInputElement>('Note title')

test('Open notes shows the Notes tool, with its shortcut', async () => {
  mountShell({}, { app: true })
  await palette()
  type('open notes')
  expect(rows()[0]!.querySelector('.g-kbd')!.textContent).toBe('⌘⇧D')
  key('Enter')
  await waitFor(closed)
  await waitFor(() => expect(shownTool()).toBe('Notes'))
})

test('New note… starts an untitled worktree note in the Notes tool, ready to name', async () => {
  const fake = mountShell(noteRoutes, { app: true })
  await run('new note')
  await waitFor(closed)
  await waitFor(() => expect(shownTool()).toBe('Notes'))
  await waitFor(async () => expect((await titleField()).value).toBe('Untitled'))
  expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([{ method: 'POST', path: '/v1/worktrees/w1/notes', body: { title: 'Untitled' } }])
  expect(document.activeElement).toBe(await titleField())
})

test('New note… with the Notes tool already open starts the note there', async () => {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'notes', worktreeByProject: { p1: 'w1' } }))
  const fake = mountShell(noteRoutes, { app: true })
  await screen.findByLabelText('Note title')
  await run('new note')
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/notes', body: { title: 'Untitled' } }))
  await waitFor(async () => expect((await titleField()).value).toBe('Untitled'))
})

test('Open pull request shows only when the worktree has a linked PR, and opens the PR tool', async () => {
  const pr = { number: 7, title: 'Add widgets', url: 'https://github.com/acme/widgets/pull/7', state: 'open', headBranch: 'checkout', updatedAt: 0 }
  mountShell({}, { app: true })
  await palette()
  expect(titles()).not.toContain('Open pull request')
  cleanup()
  mountShell({ '/v1/github/prs': { w1: pr } }, { app: true })
  await palette()
  type('open pull request')
  expect(titles()[0]).toBe('Open pull request')
  expect(rows()[0]!.querySelector('.g-kbd')!.textContent).toBe('⌘⇧R')
  key('Enter')
  await waitFor(closed)
  await waitFor(() => expect(shownTool()).toBe('Pull request'))
})
