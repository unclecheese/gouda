import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { ContextSectionState, WorktreeContext } from '@gouda/plugin-agents/contract/context.ts'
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
})
afterEach(cleanup)

const CONTEXT = '/v1/worktrees/w1/context'

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const notes = (extra: Partial<ContextSectionState> = {}): ContextSectionState => ({
  id: 'notes', label: 'Notes', defaultIncluded: true, included: true,
  budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
  items: [
    {
      id: 'project:plan', kind: 'plan', label: 'Plan', body: 'Read the code first.', details: ['Project'], origin: { author: 'agent' },
      jump: { tool: 'notes', label: 'Edit in Notes', scope: 'project', id: 'plan' },
    },
    { id: 'global:shell', kind: 'scratch', label: 'Shell', body: 'Use rg.', details: ['Everywhere'], jump: { tool: 'notes', label: 'Edit in Notes', scope: 'global', id: 'shell' } },
  ],
  compact: '## Notes\n### Plan (plan)\nRead the code first.\n### Shell (scratch)\nUse rg.',
  omitted: 3,
  ...extra,
})

const context = (sections: ContextSectionState[], block = `# Worktree: checkout (Alpha · checkout)\n\n${sections.map((s) => s.compact).join('\n\n')}`): WorktreeContext => ({
  worktree: { id: 'w1', name: 'checkout', repo: 'Alpha', branch: 'checkout' },
  sections,
  block,
})

const base = (routes: Record<string, unknown>) => ({
  '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
  '/v1/sessions': [], '/v1/sessions/running': { count: 0 }, '/v1/worktrees/w1/notes': [], '/v1/projects/p1/notes': [], '/v1/notes': [],
  ...routes,
})

function mount(routes: Record<string, unknown>) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'context', worktreeByProject: { p1: 'w1' } }))
  const fake = fakeApi(base(routes))
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const fold = async (label: string) => screen.findByRole('region', { name: label })

test('each section with something to say is a fold with its items, size and budget', async () => {
  const empty: ContextSectionState = { ...notes(), id: 'pr', label: 'Pull request', items: [], compact: '', omitted: 0 }
  mount({ [CONTEXT]: context([empty, notes()]) })
  const section = await fold('Notes')
  expect(screen.queryByRole('region', { name: 'Pull request' })).toBeNull()
  expect(screen.getByText('1 section · 2 items')).toBeTruthy()
  expect(within(section).getByText('Plan')).toBeTruthy()
  expect(within(section).getByText('Shell')).toBeTruthy()
  expect(within(section).getByText('plan')).toBeTruthy()
  expect(within(section).getByText('agent')).toBeTruthy()
  expect(within(section).getByText('+3 omitted')).toBeTruthy()
  expect(within(section).getByText('73 B · ~18 tok')).toBeTruthy()
  const meter = within(section).getByRole('meter', { name: 'Notes budget' })
  expect(Number(meter.getAttribute('aria-valuenow'))).toBeCloseTo(73 / 20_000)
  expect(meter.getAttribute('data-level')).toBeNull()
})

test('the budget meter warns from 80%', async () => {
  const full = notes({ budget: { maxItems: 1, maxBytesPerItem: 2000, overflow: 'truncate-tail' }, compact: 'x'.repeat(1600) })
  mount({ [CONTEXT]: context([full]) })
  const meter = within(await fold('Notes')).getByRole('meter', { name: 'Notes budget' })
  expect(meter.getAttribute('data-level')).toBe('warn')
  expect(within(await fold('Notes')).getByText('1.6 KB · ~400 tok')).toBeTruthy()
})

test('an item expands to show its body and details', async () => {
  mount({ [CONTEXT]: context([notes()]) })
  const section = await fold('Notes')
  expect(within(section).queryByText('Read the code first.')).toBeNull()
  fireEvent.click(within(section).getByRole('button', { name: /Plan/ }))
  expect(within(section).getByText('Read the code first.')).toBeTruthy()
  expect(within(section).getByText('Project')).toBeTruthy()
})

test('a section that could not be read shows why, and the summary counts it incomplete', async () => {
  const broken: ContextSectionState = { ...notes(), id: 'pr', label: 'Pull request', items: [], compact: '', omitted: 0, absent: { reason: 'The mirror is offline.' } }
  mount({ [CONTEXT]: context([broken, notes()]) })
  const section = await fold('Pull request')
  expect(within(section).getByRole('alert').textContent).toContain('The mirror is offline.')
  expect(screen.getByText('2 sections · 2 items · 1 incomplete')).toBeTruthy()
  expect(await fold('Notes')).toBeTruthy()
})

test('"What Claude gets" shows the exact block and its size', async () => {
  mount({ [CONTEXT]: context([notes()], '# Worktree: checkout (Alpha · checkout)\n\n## Notes') })
  const preview = await fold('What Claude gets')
  expect(within(preview).getByText('50 B · ~13 tok')).toBeTruthy()
  fireEvent.click(within(preview).getByRole('button', { name: /What Claude gets/ }))
  expect(within(preview).getByText((_, el) => el?.tagName === 'PRE' && el.textContent === '# Worktree: checkout (Alpha · checkout)\n\n## Notes')).toBeTruthy()
})

const pr = (extra: Partial<ContextSectionState> = {}): ContextSectionState => ({
  id: 'pr', label: 'Pull request', defaultIncluded: false, included: false,
  budget: { maxItems: 1, maxBytesPerItem: 4000, overflow: 'truncate-tail' },
  items: [{ id: '7', kind: 'pull request', label: '#7 Checkout' }],
  compact: '## Pull request\n#7 Checkout',
  omitted: 0,
  ...extra,
})

const preview = async () => {
  const fold = await screen.findByRole('region', { name: 'What Claude gets' })
  fireEvent.click(within(fold).getByRole('button', { name: /What Claude gets/ }))
  return () => fold.querySelector('pre')?.textContent
}

const includeBox = async (label: string) =>
  within(await fold(label)).getByRole('checkbox', { name: `Include ${label} in Claude's context` }) as HTMLInputElement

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
})

test('a selection that could not be saved shows why and puts the box back', async () => {
  mount({ [CONTEXT]: context([notes()]), [`PUT ${CONTEXT}/selection`]: new Error('The service is down.') })
  fireEvent.click(await includeBox('Notes'))
  expect((await screen.findByRole('alert')).textContent).toContain('The service is down.')
  expect((await includeBox('Notes')).checked).toBe(true)
})

test('a collapsed section stays collapsed when its box is ticked', async () => {
  mount({ [CONTEXT]: context([pr(), notes()]), [`PUT ${CONTEXT}/selection`]: context([pr({ included: true }), notes()]) })
  const section = await fold('Notes')
  fireEvent.click(within(section).getByRole('button', { name: /^Notes/ }))
  expect(within(section).queryByText('Plan')).toBeNull()
  fireEvent.click(await includeBox('Pull request'))
  await waitFor(async () => expect((await includeBox('Pull request')).checked).toBe(true))
  expect(within(await fold('Notes')).queryByText('Plan')).toBeNull()
})

test('Refresh and a change to notes read the context again', async () => {
  const fake = mount({ [CONTEXT]: context([notes()]) })
  await fold('Notes')
  fake.routes[CONTEXT] = context([notes({ label: 'Notes', items: [notes().items[0]!], omitted: 0 })])
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(screen.queryByText('Shell')).toBeNull())

  fake.routes[CONTEXT] = context([notes()])
  fake.emit('notes:changed', { scope: 'global' })
  expect(await screen.findByText('Shell')).toBeTruthy()
})

test('a failed read shows the reason', async () => {
  mount({ [CONTEXT]: new Error('The service is down.') })
  expect((await screen.findByRole('alert')).textContent).toContain('The service is down.')
})

test('Edit in Notes opens that note in the Notes tool', async () => {
  const summary: NoteSummary = { slug: 'plan', title: 'Plan', author: 'agent', kind: 'plan', included: true, updatedAt: 1 }
  const note: Note = { slug: 'plan', title: 'Plan', body: 'Read the code first.', author: 'agent', kind: 'plan', originSessionId: null, originWorktreeId: null, included: true, createdAt: 0 }
  mount({ [CONTEXT]: context([notes()]), '/v1/projects/p1/notes': [summary], '/v1/projects/p1/notes/plan': note })
  const section = await fold('Notes')
  fireEvent.click(within(section).getAllByRole('button', { name: 'Edit in Notes' })[0]!)
  await waitFor(() => expect((screen.getByLabelText('Note title') as HTMLInputElement).value).toBe('Plan'))
})

test('⌘⇧X opens the Context tool', async () => {
  const fake = fakeApi(base({ [CONTEXT]: context([notes()]) }))
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'X', metaKey: true, shiftKey: true })
  expect(await fold('Notes')).toBeTruthy()
})
