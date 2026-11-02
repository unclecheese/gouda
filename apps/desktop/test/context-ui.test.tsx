import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { ContextSectionState, WorktreeContext } from '@gouda/plugin-agents/contract/context.ts'
import { forgetContextSync } from '@gouda/plugin-agents/client/contextSync.ts'
import type { Note, NoteSummary } from '@gouda/plugin-notes/contract/notes.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

if (!globalThis.localStorage?.setItem) {
  const items = new Map<string, string>()
  const storage: Storage = {
    get length() { return items.size },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  }
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
}

beforeEach(() => {
  localStorage.clear()
  globalThis.sessionStorage?.clear?.()
  forgetContextSync()
})
afterEach(cleanup)

const CONTEXT = '/v1/worktrees/w2/context'
const MAIN_CONTEXT = '/v1/worktrees/w1/context'

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const main: Worktree = {
  id: 'w1', projectId: 'p1', name: 'Main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const worktree: Worktree = { ...main, id: 'w2', name: 'checkout', branch: 'checkout', path: '/code/alpha-checkout', isPrimary: false, order: 1 }

const section = (id: string, label: string, extra: Partial<ContextSectionState> = {}): ContextSectionState => ({
  id, label, defaultIncluded: true, included: true,
  budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
  items: [], compact: '', omitted: 0, leftOut: [],
  ...extra,
})

const notes = (extra: Partial<ContextSectionState> = {}) => section('notes', 'Notes', {
  items: [{ id: 'plan', kind: 'plan', label: 'Plan', body: 'Read the code first.', origin: { author: 'agent' }, jump: { tool: 'context', label: 'Edit note', worktreeId: 'w2', id: 'plan' } }],
  compact: '## Notes\n### Plan (plan)\nRead the code first.',
  ...extra,
})

const projectNotes = (extra: Partial<ContextSectionState> = {}) => section('project-notes', 'Project notes', {
  items: [
    { id: 'conventions', kind: 'plan', label: 'Conventions', body: 'Tabs, never spaces.', details: ['From Main'], origin: { author: 'agent' }, jump: { tool: 'context', label: 'Edit on Main', worktreeId: 'w1', id: 'conventions' } },
    { id: 'shell', kind: 'scratch', label: 'Shell', body: 'Use rg.', jump: { tool: 'context', label: 'Edit on Main', worktreeId: 'w1', id: 'shell' } },
  ],
  compact: '## Project notes\n### Conventions (plan)\nTabs, never spaces.\n### Shell (scratch)\nUse rg.',
  omitted: 3,
  ...extra,
})

const linked = (extra: Partial<ContextSectionState> = {}) => section('issues', 'Linked issues', {
  items: projectNotes().items,
  compact: '## Linked issues\n### Conventions (plan)\nTabs, never spaces.\n### Shell (scratch)\nUse rg.',
  omitted: 3,
  ...extra,
})

const global = section('global', 'Global context', {
  budget: { maxItems: 1, maxBytesPerItem: 8000, overflow: 'truncate-tail' },
  items: [{ id: 'global', kind: 'setting', label: 'Global context', body: 'Be brief.', jump: { tool: 'settings', label: 'Edit in Settings', id: 'context' } }],
  compact: '## Global context\nBe brief.',
})

const context = (sections: ContextSectionState[], block = `# Worktree: checkout (Alpha · checkout)\n\n${sections.map((s) => s.compact).join('\n\n')}`): WorktreeContext => ({
  worktree: { id: 'w2', name: 'checkout', repo: 'Alpha', branch: 'checkout' },
  sections,
  block,
})

const summary = (slug: string, title: string): NoteSummary => ({ slug, title, author: 'user', kind: 'scratch', included: true, updatedAt: 1 })
const note = (slug: string, title: string, body: string): Note => ({ ...summary(slug, title), body, originSessionId: null, originWorktreeId: null, createdAt: 0 })

const base = (routes: Record<string, unknown>) => ({
  '/v1/projects': [project], '/v1/worktrees': [main, worktree], '/v1/git/status': {}, '/v1/github/prs': {},
  '/v1/sessions': [], '/v1/worktrees/w1/notes': [], '/v1/worktrees/w2/notes': [],
  ...routes,
})

function mount(routes: Record<string, unknown>, worktreeId = 'w2') {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'context', projectId: 'p1', worktreeByProject: { p1: worktreeId } }))
  const fake = fakeApi(base(routes))
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const region = async (label: string) => screen.findByRole('region', { name: label })
const sourceRow = async (label: string) => within(await region('Sources')).findByRole('button', { name: new RegExp(`^${label}`) })
const inheritedRow = async (label: string) => within(await region('Inherited')).findByRole('button', { name: new RegExp(`^${label}`) })
const pick = async (label: string) => {
  fireEvent.click(await sourceRow(label))
  return region(label)
}

test('the left pane lists the worktree\'s notes, what it inherits, then every other source with something to say', async () => {
  const empty = section('pr', 'Pull request')
  mount({ [CONTEXT]: context([empty, notes(), projectNotes(), global, linked()]), '/v1/worktrees/w2/notes': [summary('plan', 'Plan')] })
  const own = await region('Notes')
  expect(within(own).getByText('Scratchpad')).toBeTruthy()
  expect(within(own).getByText('Plan')).toBeTruthy()
  expect(within(own).getByText('45 B · ~11 tok')).toBeTruthy()
  const inherited = await region('Inherited')
  await waitFor(() => expect(within(inherited).getAllByRole('button').map((row) => row.textContent)).toEqual(['ConventionsMain', 'ShellMain', 'Global contextSettings']))
  const sources = await region('Sources')
  expect(within(sources).getByText('Also told to Claude')).toBeTruthy()
  expect(within(sources).getAllByRole('button').map((row) => row.querySelector('.context-source-label')?.textContent)).toEqual(['Linked issues'])
  expect(screen.getByText('4 sections · 6 items')).toBeTruthy()
  expect(screen.queryByText(/go to every workspace/)).toBeNull()
})

test('the notes editor is on show until a source is picked, and picking a note brings it back', async () => {
  mount({ [CONTEXT]: context([notes(), linked()]), '/v1/worktrees/w2/notes': [summary('plan', 'Plan')], '/v1/worktrees/w2/notes/plan': note('plan', 'Plan', 'Read the code first.') })
  await waitFor(() => expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Scratchpad'))
  const detail = await pick('Linked issues')
  expect(screen.queryByLabelText('Note title')).toBeNull()
  expect(within(detail).getByText('Tabs, never spaces.')).toBeTruthy()
  expect((await sourceRow('Linked issues')).classList.contains('selected')).toBe(true)

  fireEvent.click(within(await region('Notes')).getByText('Plan'))
  await waitFor(() => expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Plan'))
  expect(screen.queryByRole('region', { name: 'Linked issues' })).toBeNull()
  expect((await sourceRow('Linked issues')).classList.contains('selected')).toBe(false)
})

test('a picked source shows its items, size and budget', async () => {
  mount({ [CONTEXT]: context([notes(), linked()]) })
  const detail = await pick('Linked issues')
  expect(within(detail).getByText('Conventions')).toBeTruthy()
  expect(within(detail).getByText('Use rg.')).toBeTruthy()
  expect(within(detail).getByText('From Main')).toBeTruthy()
  expect(within(detail).getByText('agent')).toBeTruthy()
  expect(within(detail).getByText('+3 omitted')).toBeTruthy()
  expect(within(detail).getByText('87 B · ~22 tok')).toBeTruthy()
  const meter = within(detail).getByRole('meter', { name: 'Linked issues budget' })
  expect(Number(meter.getAttribute('aria-valuenow'))).toBeCloseTo(87 / 20_000)
  expect(meter.getAttribute('data-level')).toBeNull()
})

test('the budget meter warns from 80%', async () => {
  const full = linked({ budget: { maxItems: 1, maxBytesPerItem: 2000, overflow: 'truncate-tail' }, compact: 'x'.repeat(1600) })
  mount({ [CONTEXT]: context([full]) })
  const detail = await pick('Linked issues')
  expect(within(detail).getByRole('meter', { name: 'Linked issues budget' }).getAttribute('data-level')).toBe('warn')
  expect(within(detail).getByText('1.6 KB · ~400 tok')).toBeTruthy()
})

test('an item folds away and back', async () => {
  mount({ [CONTEXT]: context([linked()]) })
  const detail = await pick('Linked issues')
  fireEvent.click(within(detail).getByRole('button', { name: /Conventions/ }))
  expect(within(detail).queryByText('Tabs, never spaces.')).toBeNull()
  fireEvent.click(within(detail).getByRole('button', { name: /Conventions/ }))
  expect(within(detail).getByText('Tabs, never spaces.')).toBeTruthy()
})

test('a section that could not be read says so in the list and why when picked', async () => {
  const broken = section('pr', 'Pull request', { absent: { reason: 'The mirror is offline.' } })
  mount({ [CONTEXT]: context([broken, notes()]) })
  expect(within(await sourceRow('Pull request')).getByText('incomplete')).toBeTruthy()
  expect(screen.getByText('2 sections · 1 item · 1 incomplete')).toBeTruthy()
  const detail = await pick('Pull request')
  expect(within(detail).getByRole('alert').textContent).toContain('The mirror is offline.')
})

test('Main says its notes go to every workspace in the project', async () => {
  mount({ [MAIN_CONTEXT]: { ...context([notes()]), worktree: { id: 'w1', name: 'Main', repo: 'Alpha', branch: 'main' } } }, 'w1')
  expect(await screen.findByText('Notes here go to every workspace in this project, as well as to this one.')).toBeTruthy()
})

test('"What Claude gets" shows the exact block and its size', async () => {
  mount({ [CONTEXT]: context([notes()], '# Worktree: checkout (Alpha · checkout)\n\n## Notes') })
  const preview = await region('What Claude gets')
  expect(within(preview).getByText('50 B · ~13 tok')).toBeTruthy()
  fireEvent.click(within(preview).getByRole('button', { name: /What Claude gets/ }))
  expect(within(preview).getByText((_, el) => el?.tagName === 'PRE' && el.textContent === '# Worktree: checkout (Alpha · checkout)\n\n## Notes')).toBeTruthy()
})

const pr = (extra: Partial<ContextSectionState> = {}): ContextSectionState => section('pr', 'Pull request', {
  defaultIncluded: false, included: false,
  budget: { maxItems: 1, maxBytesPerItem: 4000, overflow: 'truncate-tail' },
  items: [{ id: '7', kind: 'pull request', label: '#7 Checkout' }],
  compact: '## Pull request\n#7 Checkout',
  ...extra,
})

const preview = async () => {
  const fold = await screen.findByRole('region', { name: 'What Claude gets' })
  fireEvent.click(within(fold).getByRole('button', { name: /What Claude gets/ }))
  return () => fold.querySelector('pre')?.textContent
}

const includeBox = async (label: string) =>
  (await screen.findAllByRole('checkbox', { name: `Include ${label} in Claude's context` }))[0] as HTMLInputElement

test('ticking a section saves the whole selection and shows the new block', async () => {
  const fake = mount({
    [CONTEXT]: context([pr(), notes()], '# Worktree: checkout (Alpha · checkout)\n\n## Notes'),
    [`PUT ${CONTEXT}/selection`]: context([pr({ included: true }), notes()], '# Worktree: checkout (Alpha · checkout)\n\n## Pull request\n\n## Notes'),
  })
  const block = await preview()
  expect((await includeBox('Notes')).checked).toBe(true)
  const box = await includeBox('Pull request')
  expect(box.checked).toBe(false)
  fireEvent.click(box)
  expect(fake.calls).toContainEqual({ method: 'PUT', path: `${CONTEXT}/selection`, body: { pr: true, notes: true } })
  await waitFor(() => expect(block()).toBe('# Worktree: checkout (Alpha · checkout)\n\n## Pull request\n\n## Notes'))
  expect((await includeBox('Pull request')).checked).toBe(true)
  expect(screen.queryByRole('region', { name: 'Pull request' })).toBeNull()
})

test('a selection that could not be saved shows why and puts the box back', async () => {
  mount({ [CONTEXT]: context([notes()]), [`PUT ${CONTEXT}/selection`]: new Error('The service is down.') })
  fireEvent.click(await includeBox('Notes'))
  expect((await screen.findByRole('alert')).textContent).toContain('The service is down.')
  expect((await includeBox('Notes')).checked).toBe(true)
})

test('an inherited note is ticked by default, shows on the right when picked, and unticking it leaves it out of this worktree', async () => {
  const left = projectNotes({ leftOut: ['shell'], compact: '## Project notes\n### Conventions (plan)\nTabs, never spaces.' })
  const fake = mount({ [CONTEXT]: context([notes(), projectNotes(), global]), [`PUT ${CONTEXT}/selection`]: context([notes(), left, global]) })
  const box = (label: string, from: string) => screen.getAllByRole('checkbox', { name: `Include ${label} from ${from} in Claude's context` })[0] as HTMLInputElement
  await inheritedRow('Shell')
  expect([box('Conventions', 'Main').checked, box('Shell', 'Main').checked, box('Global context', 'Settings').checked]).toEqual([true, true, true])

  fireEvent.click(await inheritedRow('Shell'))
  const detail = await region('Shell')
  expect(within(detail).getByText('Use rg.')).toBeTruthy()
  expect(within(detail).getByText('From Main')).toBeTruthy()
  expect((await inheritedRow('Shell')).classList.contains('selected')).toBe(true)

  fireEvent.click(box('Shell', 'Main'))
  expect(fake.calls).toContainEqual({ method: 'PUT', path: `${CONTEXT}/selection`, body: { 'project-notes/shell': false } })
  await waitFor(() => expect(box('Shell', 'Main').checked).toBe(false))
  expect(box('Conventions', 'Main').checked).toBe(true)
})

test('ticking an inherited note whose section is off turns the section back on', async () => {
  const fake = mount({ [CONTEXT]: context([notes(), projectNotes({ included: false })]) })
  await inheritedRow('Shell')
  const box = screen.getByRole('checkbox', { name: "Include Shell from Main in Claude's context" }) as HTMLInputElement
  expect(box.checked).toBe(false)
  fireEvent.click(box)
  expect(fake.calls).toContainEqual({ method: 'PUT', path: `${CONTEXT}/selection`, body: { 'project-notes/shell': true, 'project-notes': true } })
})

test('Main inherits the global context, ticked by default, and lists it as not set when it is empty', async () => {
  const fake = mount({ [MAIN_CONTEXT]: { ...context([notes(), global]), worktree: { id: 'w1', name: 'Main', repo: 'Alpha', branch: 'main' } } }, 'w1')
  const box = await screen.findByRole('checkbox', { name: "Include Global context from Settings in Claude's context" }) as HTMLInputElement
  expect(box.checked).toBe(true)
  fireEvent.click(box)
  expect(fake.calls).toContainEqual({ method: 'PUT', path: `${MAIN_CONTEXT}/selection`, body: { 'global/global': false } })

  cleanup()
  mount({ [MAIN_CONTEXT]: { ...context([notes(), section('global', 'Global context')]), worktree: { id: 'w1', name: 'Main', repo: 'Alpha', branch: 'main' } } }, 'w1')
  const unset = await inheritedRow('Global context')
  expect(unset.textContent).toBe('Global contextNot set')
  expect(within(await region('Inherited')).queryByText('Nothing inherited.')).toBeNull()
  fireEvent.click(unset)
  expect(await screen.findByRole('region', { name: 'Global context' })).toBeTruthy()
})

test('a worktree lists the global context as not set beside what it inherits from Main', async () => {
  mount({ [CONTEXT]: context([notes(), projectNotes(), section('global', 'Global context')]) })
  const inherited = await region('Inherited')
  await waitFor(() => expect(within(inherited).getAllByRole('button').map((row) => row.textContent)).toEqual(['ConventionsMain', 'ShellMain', 'Global contextNot set']))
})

test('Refresh, a change to notes and a change to settings read the context again', async () => {
  const fake = mount({ [CONTEXT]: context([notes(), linked()]) })
  await sourceRow('Linked issues')
  fake.routes[CONTEXT] = context([notes()])
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Linked issues/ })).toBeNull())

  fake.routes[CONTEXT] = context([notes(), projectNotes()])
  fake.emit('notes:changed', { worktreeId: 'w1' })
  expect(await inheritedRow('Conventions')).toBeTruthy()

  fake.routes[CONTEXT] = context([notes(), projectNotes(), global])
  fake.emit('settings:changed', {})
  expect(await inheritedRow('Global context')).toBeTruthy()
})

test('a failed read shows the reason', async () => {
  mount({ [CONTEXT]: new Error('The service is down.') })
  expect((await screen.findByRole('alert')).textContent).toContain('The service is down.')
})

test('Edit on Main opens Main\'s Context tool on that note', async () => {
  mount({
    [CONTEXT]: context([notes(), projectNotes()]),
    [MAIN_CONTEXT]: context([notes()]),
    '/v1/worktrees/w1/notes': [summary('conventions', 'Conventions')],
    '/v1/worktrees/w1/notes/conventions': note('conventions', 'Conventions', 'Tabs, never spaces.'),
  })
  fireEvent.click(await inheritedRow('Conventions'))
  const detail = await region('Conventions')
  fireEvent.click(within(detail).getByRole('button', { name: 'Edit on Main' }))
  await waitFor(() => expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Conventions'))
  expect(await screen.findByText('Notes here go to every workspace in this project, as well as to this one.')).toBeTruthy()
})

test('Edit in Settings opens the Global context page', async () => {
  mount({ [CONTEXT]: context([notes(), global]), '/v1/settings': { globalContext: 'Be brief.' } })
  fireEvent.click(await inheritedRow('Global context'))
  const detail = await region('Global context')
  fireEvent.click(within(detail).getByRole('button', { name: 'Edit in Settings' }))
  expect(((await screen.findByRole('textbox', { name: 'Global context' })) as HTMLTextAreaElement).value).toBe('Be brief.')
})

test('⌘⇧X opens the Context tool', async () => {
  const fake = fakeApi(base({ [MAIN_CONTEXT]: context([notes()]) }))
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'X', metaKey: true, shiftKey: true })
  expect(await region('Sources')).toBeTruthy()
})

const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id, worktreeId: 'w2', title: `Session ${id}`, harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null, ...extra,
})

const sessions = [session('s1', { title: 'Older', order: 0, createdAt: 1 }), session('s2', { title: 'Newer', order: 1, createdAt: 2 }), session('s0', { title: 'Closed', createdAt: 3, closedAt: 4 })]

const sent = (queued: boolean, sections: Record<string, string> = { notes: notes().compact }) => ({ queued, sections })

const sendButton = () => screen.findByRole('button', { name: 'Send context' })
const pill = () => document.querySelector('.context-send .g-badge')?.textContent

test('Send context sends to the most recent running session and says so', async () => {
  const fake = mount({ [CONTEXT]: context([notes()]), '/v1/sessions': sessions, 'POST /v1/sessions/s2/context': sent(false) })
  const picker = (await screen.findByRole('combobox', { name: 'Session' })) as HTMLSelectElement
  expect(picker.value).toBe('s2')
  expect([...picker.options].map((o) => o.textContent)).toEqual(['Older', 'Newer'])
  await waitFor(() => expect(pill()).toBe('Not sent yet'))
  fireEvent.click(await sendButton())
  expect(await screen.findByText('Sent.')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/sessions/s2/context', body: undefined })
  expect(pill()).toBe('Sent just now')
})

test('a send to a busy session is queued', async () => {
  mount({ [CONTEXT]: context([notes()]), '/v1/sessions': sessions, 'POST /v1/sessions/s2/context': sent(true) })
  fireEvent.click(await sendButton())
  expect(await screen.findByText('Queued. It goes to Claude when it is free.')).toBeTruthy()
})

test('a picked session is the one that gets the context', async () => {
  const fake = mount({ [CONTEXT]: context([notes()]), '/v1/sessions': sessions, 'POST /v1/sessions/s1/context': sent(false) })
  fireEvent.change(await screen.findByRole('combobox', { name: 'Session' }), { target: { value: 's1' } })
  fireEvent.click(await sendButton())
  await screen.findByText('Sent.')
  expect(fake.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/v1/sessions/s1/context'])
})

test('a failed send shows the reason in the banner', async () => {
  mount({ [CONTEXT]: context([notes()]), '/v1/sessions': sessions, 'POST /v1/sessions/s2/context': new Error('That session is closed.') })
  fireEvent.click(await sendButton())
  expect((await screen.findByRole('alert')).textContent).toContain('That session is closed.')
  expect(pill()).toBe('Not sent yet')
})

test('a send with nothing selected says why and sends nothing', async () => {
  const fake = mount({ [CONTEXT]: context([notes({ included: false })], ''), '/v1/sessions': sessions })
  fireEvent.click(await sendButton())
  expect((await screen.findByRole('alert')).textContent).toContain('Nothing selected.')
  expect(fake.calls.filter((c) => c.method === 'POST')).toEqual([])
})

test('with no session in the worktree, the footer says so before anything is sent', async () => {
  mount({ [CONTEXT]: context([notes()]), '/v1/sessions': [sessions[2]] })
  expect(await screen.findByText('No session is running in this worktree.')).toBeTruthy()
  expect(screen.queryByRole('combobox', { name: 'Session' })).toBeNull()
  expect(((await sendButton()) as HTMLButtonElement).disabled).toBe(true)
})

test('the pill compares against what the service says it sent', async () => {
  const fake = mount({ [CONTEXT]: context([notes()]), '/v1/sessions': sessions, 'POST /v1/sessions/s2/context': sent(false, { notes: '## Notes\nnewer' }) })
  fireEvent.click(await sendButton())
  await screen.findByText('Sent.')
  await waitFor(() => expect(pill()).toBe('1 change since you sent it'))
  fake.routes[CONTEXT] = context([notes({ compact: '## Notes\nnewer' })])
  fake.emit('notes:changed', { worktreeId: 'w2' })
  await waitFor(() => expect(pill()).toBe('Sent just now'))
})

test('the pill counts the sections that changed since the send, per session', async () => {
  const docs = (compact: string): ContextSectionState => ({ ...notes(), id: 'docs', label: 'Docs', compact })
  const fake = mount({ [CONTEXT]: context([pr(), notes(), docs('## Docs\nv1')]), '/v1/sessions': sessions, 'POST /v1/sessions/s2/context': sent(false, { notes: notes().compact, docs: '## Docs\nv1' }) })
  fireEvent.click(await sendButton())
  await waitFor(() => expect(pill()).toBe('Sent just now'))

  fake.routes[CONTEXT] = context([pr(), notes(), docs('## Docs\nv2')])
  fake.emit('notes:changed', { worktreeId: 'w2' })
  await waitFor(() => expect(pill()).toBe('1 change since you sent it'))
  expect(document.querySelector('.context-send .g-badge')?.getAttribute('data-tone')).toBe('warn')

  fake.routes[CONTEXT] = context([pr({ included: true }), notes(), docs('## Docs\nv2')])
  fake.emit('notes:changed', { worktreeId: 'w2' })
  await waitFor(() => expect(pill()).toBe('2 changes since you sent it'))

  fireEvent.change(screen.getByRole('combobox', { name: 'Session' }), { target: { value: 's1' } })
  expect(pill()).toBe('Not sent yet')
})
