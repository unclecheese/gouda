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
const P = '/v1/projects/p1/notes'
const G = '/v1/notes'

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
    [P]: [],
    [G]: [],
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
const groupCount = (label: string) => screen.getByRole('region', { name: `${label} notes` }).querySelector('.notes-count')!.textContent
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
  expect(groupCount('Worktree')).toBe('3')
  expect(titleField().value).toBe('Scratchpad')
  expect(bodyField().value).toBe('jotting')
  expect(document.querySelector('.notes-badge')!.textContent).toBe('Worktree')
})

test('an untouched scratchpad writes nothing until the first keystroke', async () => {
  const fake = mount({ [`POST ${W}`]: { slug: 'scratchpad' } })
  await openNotes()
  expect(rowTitles()).toEqual(['Scratchpad'])
  expect(titleField().value).toBe('Scratchpad')
  expect(within(row('Scratchpad')).getByLabelText<HTMLInputElement>("Include in Claude's context").disabled).toBe(true)
  expect(writes(fake.calls)).toEqual([])

  fireEvent.input(bodyField(), { target: { value: 'first thought' } })
  await waitFor(() => expect(writes(fake.calls)).toEqual([
    { method: 'POST', path: W, body: { title: 'Scratchpad', scratchpad: true } },
    { method: 'PATCH', path: `${W}/scratchpad`, body: { body: 'first thought' } },
  ]))
  expect(await screen.findByText('Note saved')).toBeTruthy()
})

test('Enter on a row control acts on the control, not the row', async () => {
  mount(withPlan)
  await openNotes()
  await waitFor(() => expect(row('Plan')).toBeTruthy())
  fireEvent.keyDown(within(row('Plan')).getByLabelText("Include in Claude's context"), { key: 'Enter' })
  await Promise.resolve()
  expect(titleField().value).toBe('Scratchpad')
  fireEvent.keyDown(row('Plan'), { key: 'Enter' })
  await waitFor(() => expect(titleField().value).toBe('Plan'))
})

test('deleting the scratchpad offers a fresh one that is written on the next keystroke', async () => {
  const fake = mount({ [`POST ${W}`]: { slug: 'scratchpad' }, [`${W}/scratchpad`]: note('scratchpad', 'Scratchpad', 'one') })
  await openNotes()
  fake.routes[W] = [summary('scratchpad', 'Scratchpad', 1)]
  fireEvent.input(bodyField(), { target: { value: 'one' } })
  await waitFor(() => expect(row('Scratchpad').querySelector('[title="Delete"]')).toBeTruthy())
  fake.routes[W] = []
  const button = within(row('Scratchpad')).getByTitle('Delete')
  fireEvent.click(button)
  fireEvent.click(button)
  await waitFor(() => expect(bodyField().value).toBe(''))
  fireEvent.input(bodyField(), { target: { value: 'two' } })
  await waitFor(() => expect(writes(fake.calls)).toEqual([
    { method: 'POST', path: W, body: { title: 'Scratchpad', scratchpad: true } },
    { method: 'PATCH', path: `${W}/scratchpad`, body: { body: 'one' } },
    { method: 'DELETE', path: `${W}/scratchpad` },
    { method: 'POST', path: W, body: { title: 'Scratchpad', scratchpad: true } },
    { method: 'PATCH', path: `${W}/scratchpad`, body: { body: 'two' } },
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

test('project and Everywhere groups sit beside the worktree, each with a count and +', async () => {
  const fake = mount({
    ...withPlan,
    [P]: [summary('conventions', 'Conventions', 4)],
    [G]: [summary('shell', 'Shell tricks', 3), summary('keys', 'Keyboard', 2)],
    [`${P}/conventions`]: note('conventions', 'Conventions', 'Tabs'),
    [`POST ${G}`]: { slug: 'untitled' },
    [`${G}/untitled`]: note('untitled', 'Untitled', ''),
  })
  await openNotes()
  await waitFor(() => expect(rowTitles()).toEqual(['Scratchpad', 'Plan', 'Conventions', 'Shell tricks', 'Keyboard']))
  expect([groupCount('Worktree'), groupCount('Project'), groupCount('Everywhere')]).toEqual(['2', '1', '2'])
  expect(document.querySelector('.notes-head .notes-count')!.textContent).toBe('5')

  fireEvent.click(row('Conventions'))
  await waitFor(() => expect(titleField().value).toBe('Conventions'))
  expect(document.querySelector('.notes-badge')!.textContent).toBe('Project')

  fireEvent.click(screen.getByLabelText('New note for everywhere'))
  await waitFor(() => expect(titleField().value).toBe('Untitled'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: G, body: { title: 'Untitled' } })
  expect(document.querySelector('.notes-badge')!.textContent).toBe('Everywhere')
  expect(screen.getByLabelText('New project note')).toBeTruthy()
})

test('the filter matches titles and slugs across every group', async () => {
  mount({ ...withPlan, [P]: [summary('conventions', 'House style', 4)], [G]: [summary('shell', 'Shell tricks', 3)] })
  await openNotes()
  await waitFor(() => expect(rowTitles()).toHaveLength(4))
  fireEvent.input(screen.getByPlaceholderText('Filter notes…'), { target: { value: 'CONV' } })
  expect(rowTitles()).toEqual(['House style'])
  fireEvent.input(screen.getByPlaceholderText('Filter notes…'), { target: { value: 's' } })
  expect(rowTitles()).toEqual(['Scratchpad', 'House style', 'Shell tricks'])
  expect(document.querySelector('.notes-head .notes-count')!.textContent).toBe('3')
})

test('notes written elsewhere appear without a refresh', async () => {
  const fake = mount(withPlan)
  await openNotes()
  await waitFor(() => expect(rowTitles()).toEqual(['Scratchpad', 'Plan']))
  fake.routes[G] = [summary('from-api', 'From the API', 9)]
  fake.routes[P] = [summary('other', 'Other project', 9)]
  fake.emit('notes:changed', { scope: 'project', projectId: 'p2' })
  fake.emit('notes:changed', { scope: 'global' })
  await waitFor(() => expect(rowTitles()).toEqual(['Scratchpad', 'Plan', 'From the API']))
  fake.routes[W] = [summary('agent-note', 'Agent note', 10), ...withPlan[W]]
  fake.emit('notes:changed', { scope: 'worktree', worktreeId: 'w1' })
  await waitFor(() => expect(rowTitles()).toEqual(['Scratchpad', 'Agent note', 'Plan', 'From the API']))
})

test('a failed save keeps the text and the error, reopening restores it, and the next save retries', async () => {
  const fake = await openPlan(mount(withPlan))
  const patch = fake.api.patch
  fake.api.patch = async () => {
    throw new Error('The disk is full.')
  }
  fireEvent.input(bodyField(), { target: { value: 'precious words' } })
  fireEvent.blur(bodyField())
  expect((await screen.findByRole('alert')).textContent).toBe('The disk is full.')
  expect(bodyField().value).toBe('precious words')
  expect(screen.queryByText('Note saved')).toBeNull()

  fireEvent.click(row('Scratchpad'))
  await waitFor(() => expect(titleField().value).toBe('Scratchpad'))
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(row('Plan'))
  await waitFor(() => expect(bodyField().value).toBe('precious words'))
  expect(screen.getByRole('alert').textContent).toBe('The disk is full.')

  fake.api.patch = patch
  fireEvent.input(bodyField(), { target: { value: 'precious words, saved' } })
  fireEvent.blur(bodyField())
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  expect(fake.calls).toContainEqual({ method: 'PATCH', path: `${W}/plan`, body: { body: 'precious words, saved' } })
  expect(screen.getByText('Note saved')).toBeTruthy()
})

test('unsaved edits survive the tool closing', async () => {
  const offline = await openPlan(mount(withPlan))
  offline.api.patch = async () => {
    throw new Error('Offline.')
  }
  fireEvent.input(bodyField(), { target: { value: 'kept locally' } })
  fireEvent.blur(bodyField())
  await screen.findByRole('alert')
  cleanup()
  const online = mount(withPlan)
  await openNotes()
  await waitFor(() => expect(bodyField().value).toBe('kept locally'))
  fireEvent.input(bodyField(), { target: { value: 'kept locally, then saved' } })
  fireEvent.blur(bodyField())
  await waitFor(() => expect(writes(online.calls)).toEqual([{ method: 'PATCH', path: `${W}/plan`, body: { body: 'kept locally, then saved' } }]))
})

test('saves to one note coalesce into one write in flight and one follow-up', async () => {
  const fake = await openPlan(mount(withPlan))
  const held: Array<() => void> = []
  const sent: unknown[] = []
  fake.api.patch = async <T,>(_path: string, body: unknown) => {
    sent.push(body)
    await new Promise<void>((resolve) => held.push(resolve))
    return null as T
  }
  fireEvent.input(bodyField(), { target: { value: 'a' } })
  fireEvent.blur(bodyField())
  await waitFor(() => expect(sent).toEqual([{ body: 'a' }]))
  for (const text of ['ab', 'abc', 'abcd']) {
    fireEvent.input(bodyField(), { target: { value: text } })
    fireEvent.blur(bodyField())
    await Promise.resolve()
  }
  expect(sent).toEqual([{ body: 'a' }])
  held.shift()!()
  await waitFor(() => expect(sent).toEqual([{ body: 'a' }, { body: 'abcd' }]))
  held.shift()!()
  await waitFor(() => expect(screen.getByText('Note saved')).toBeTruthy())
  expect(sent).toHaveLength(2)
})

test('each note has an include box, on by default, and toggling it says so to the service', async () => {
  const fake = mount({ ...withPlan, [W]: [summary('plan', 'Plan', 2), { ...summary('secret', 'Secret', 1), included: false }] })
  await openNotes()
  await waitFor(() => expect(rowTitles()).toEqual(['Scratchpad', 'Plan', 'Secret']))
  const box = (title: string) => within(row(title)).queryByLabelText<HTMLInputElement>("Include in Claude's context")
  expect(box('Scratchpad')!.disabled).toBe(true)
  expect(box('Plan')!.checked).toBe(true)
  expect(box('Secret')!.checked).toBe(false)
  const toolbarBox = () => within(screen.getByRole('toolbar')).getByLabelText<HTMLInputElement>("Include in Claude's context")
  expect(toolbarBox().disabled).toBe(true)

  fake.routes[W] = [{ ...summary('plan', 'Plan', 2), included: false }, { ...summary('secret', 'Secret', 1), included: false }]
  fireEvent.click(box('Plan')!)
  await waitFor(() => expect(box('Plan')!.checked).toBe(false))
  expect(writes(fake.calls)).toEqual([{ method: 'POST', path: `${W}/plan/included`, body: { included: false } }])

  fireEvent.click(row('Plan'))
  await waitFor(() => expect(titleField().value).toBe('Plan'))
  expect(toolbarBox().disabled).toBe(false)
  await waitFor(() => expect(toolbarBox().checked).toBe(false))
  fake.routes[W] = [summary('plan', 'Plan', 2), { ...summary('secret', 'Secret', 1), included: false }]
  fireEvent.click(toolbarBox())
  await waitFor(() => expect(toolbarBox().checked).toBe(true))
  expect(writes(fake.calls).at(-1)).toEqual({ method: 'POST', path: `${W}/plan/included`, body: { included: true } })
})
