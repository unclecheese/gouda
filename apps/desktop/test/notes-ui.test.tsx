import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { Note, NoteSummary } from '@gouda/plugin-notes/contract/notes.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  globalThis.sessionStorage?.clear?.()
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

const W = '/v1/worktrees/w1/notes'

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree = (extra: Partial<Worktree> = {}): Worktree => ({
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0, ...extra,
})
const summary = (slug: string, title: string, updatedAt: number): NoteSummary => ({ slug, title, author: 'user', kind: 'scratch', included: true, updatedAt })
const note = (slug: string, title: string, body: string): Note => ({
  slug, title, body, author: 'user', kind: 'scratch', originSessionId: null, originWorktreeId: 'w1', included: true, createdAt: 0,
})

function mount(routes: Record<string, unknown>, extra: Partial<Worktree> = {}) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree(extra)],
    '/v1/git/status': {},
    '/v1/github/prs': {},
    '/v1/sessions': [],
    '/v1/sessions/running': { count: 0 },
    [W]: [],
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const withPlan = {
  [W]: [summary('plan', 'Plan', 2), summary('scratchpad', 'Scratchpad', 1)],
  [`${W}/plan`]: note('plan', 'Plan', 'Read the code'),
  [`${W}/scratchpad`]: note('scratchpad', 'Scratchpad', 'jotting'),
}

async function openNotes() {
  await waitFor(() => expect(screen.getByTitle('Notes').hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByTitle('Notes'))
  await screen.findByLabelText('Note title')
}

const titleField = () => screen.getByLabelText<HTMLInputElement>('Note title')
const bodyField = () => screen.getByLabelText<HTMLTextAreaElement>('Note body')
const rowTitles = () => [...document.querySelectorAll('.notes-row-title')].map((r) => r.textContent)
const row = (title: string) => [...document.querySelectorAll<HTMLElement>('.notes-row')].find((r) => r.querySelector('.notes-row-title')?.textContent === title)!
const writes = (calls: Array<{ method: string; path: string }>) => calls.filter((c) => c.method !== 'GET')

async function openPlan(fake: ReturnType<typeof mount>) {
  await openNotes()
  await waitFor(() => expect(row('Plan')).toBeTruthy())
  fireEvent.click(row('Plan'))
  await waitFor(() => expect(titleField().value).toBe('Plan'))
  return fake
}

test('the worktree group lists the scratchpad first, then notes newest first', async () => {
  mount({ ...withPlan, [W]: [summary('newer', 'Newer', 3), summary('plan', 'Plan', 2), summary('scratchpad', 'Scratchpad', 1)] })
  await openNotes()
  await waitFor(() => expect(rowTitles()).toEqual(['Scratchpad', 'Newer', 'Plan']))
  const group = screen.getByRole('region', { name: 'Worktree notes' })
  expect(within(group).getByText('3')).toBeTruthy()
  expect(titleField().value).toBe('Scratchpad')
  expect(bodyField().value).toBe('jotting')
  expect(document.querySelector('.notes-badge')!.textContent).toBe('Worktree')
})

test('an untouched scratchpad writes nothing until the first keystroke', async () => {
  const fake = mount({ [`POST ${W}`]: { slug: 'scratchpad' } })
  await openNotes()
  expect(rowTitles()).toEqual(['Scratchpad'])
  expect(titleField().value).toBe('Scratchpad')
  expect(writes(fake.calls)).toEqual([])

  fireEvent.input(bodyField(), { target: { value: 'first thought' } })
  await waitFor(() => expect(writes(fake.calls)).toEqual([
    { method: 'POST', path: W, body: { title: 'Scratchpad', scratchpad: true } },
    { method: 'PATCH', path: `${W}/scratchpad`, body: { body: 'first thought' } },
  ]))
})

test('+ creates an Untitled note, opens it and selects the title', async () => {
  const fake = mount({ [`POST ${W}`]: { slug: 'untitled' }, [`${W}/untitled`]: note('untitled', 'Untitled', '') })
  await openNotes()
  fake.routes[W] = [summary('untitled', 'Untitled', 5)]
  fireEvent.click(screen.getByLabelText('New worktree note'))
  await waitFor(() => expect(titleField().value).toBe('Untitled'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: W, body: { title: 'Untitled' } })
  expect(rowTitles()).toEqual(['Scratchpad', 'Untitled'])
  expect(row('Untitled').classList.contains('selected')).toBe(true)
  await waitFor(() => expect(document.activeElement).toBe(titleField()))
  expect([titleField().selectionStart, titleField().selectionEnd]).toEqual([0, 'Untitled'.length])
})

test('body edits save after 1500ms and toast', async () => {
  const fake = await openPlan(mount(withPlan))
  vi.useFakeTimers()
  fireEvent.input(bodyField(), { target: { value: 'Read the code twice' } })
  await vi.advanceTimersByTimeAsync(1499)
  expect(writes(fake.calls)).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(writes(fake.calls)).toEqual([{ method: 'PATCH', path: `${W}/plan`, body: { body: 'Read the code twice' } }])
  expect(screen.getByText('Note saved')).toBeTruthy()
})

test('title edits save after 800ms, and an empty title is never sent', async () => {
  const fake = await openPlan(mount(withPlan))
  vi.useFakeTimers()
  fireEvent.input(titleField(), { target: { value: '' } })
  await vi.advanceTimersByTimeAsync(1000)
  expect(writes(fake.calls)).toEqual([])
  fireEvent.input(titleField(), { target: { value: 'The plan' } })
  await vi.advanceTimersByTimeAsync(799)
  expect(writes(fake.calls)).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(writes(fake.calls)).toEqual([{ method: 'POST', path: `${W}/plan/title`, body: { title: 'The plan' } }])
})

test('blur saves straight away', async () => {
  const fake = await openPlan(mount(withPlan))
  fireEvent.input(bodyField(), { target: { value: 'edited' } })
  fireEvent.blur(bodyField())
  await waitFor(() => expect(writes(fake.calls)).toEqual([{ method: 'PATCH', path: `${W}/plan`, body: { body: 'edited' } }]))
})

test('switching to Preview saves and renders the Markdown', async () => {
  const fake = await openPlan(mount(withPlan))
  fireEvent.input(bodyField(), { target: { value: '# Heading\n\n- one' } })
  fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
  await waitFor(() => expect(writes(fake.calls)).toEqual([{ method: 'PATCH', path: `${W}/plan`, body: { body: '# Heading\n\n- one' } }]))
  expect(document.querySelector('.notes-preview h1')!.textContent).toBe('Heading')
  expect(document.querySelector('.notes-preview li')!.textContent).toBe('one')
  expect(screen.queryByLabelText('Note body')).toBeNull()
})

test('opening another note saves the one being left', async () => {
  const fake = await openPlan(mount(withPlan))
  fireEvent.input(bodyField(), { target: { value: 'left behind' } })
  fireEvent.click(row('Scratchpad'))
  await waitFor(() => expect(titleField().value).toBe('Scratchpad'))
  expect(writes(fake.calls)).toEqual([{ method: 'PATCH', path: `${W}/plan`, body: { body: 'left behind' } }])
})

test('closing the tool saves pending edits', async () => {
  const fake = await openPlan(mount(withPlan))
  fireEvent.input(titleField(), { target: { value: 'Plan B' } })
  cleanup()
  await waitFor(() => expect(writes(fake.calls)).toEqual([{ method: 'POST', path: `${W}/plan/title`, body: { title: 'Plan B' } }]))
})

test('delete asks first, then lands back on the scratchpad', async () => {
  const fake = await openPlan(mount(withPlan))
  const button = within(row('Plan')).getByTitle('Delete')
  fireEvent.click(button)
  expect(button.textContent).toBe('Delete note?')
  expect(writes(fake.calls)).toEqual([])
  fake.routes[W] = [summary('scratchpad', 'Scratchpad', 1)]
  fireEvent.click(button)
  await waitFor(() => expect(titleField().value).toBe('Scratchpad'))
  expect(writes(fake.calls)).toEqual([{ method: 'DELETE', path: `${W}/plan` }])
  expect(rowTitles()).toEqual(['Scratchpad'])
  expect(row('Scratchpad').classList.contains('selected')).toBe(true)
})

test('the tool returns to the note you were on', async () => {
  await openPlan(mount(withPlan))
  cleanup()
  mount(withPlan)
  await openNotes()
  await waitFor(() => expect(titleField().value).toBe('Plan'))
})

test('an archived worktree keeps its notes', async () => {
  mount(withPlan, { archivedAt: 1 })
  await openNotes()
  await waitFor(() => expect(rowTitles()).toEqual(['Scratchpad', 'Plan']))
  expect(screen.queryByText('Archived')).toBeNull()
})
