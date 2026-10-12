import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import type { ProjectSource, SourceConnection, SourceItem, SourceItemList, SourceItemKey, SourceSeed } from '@gouda/plugin-sources/contract.ts'
import { IssuesSection } from '@gouda/plugin-sources/client/IssuesSection.tsx'
import { MyIssues } from '@gouda/plugin-sources/client/MyIssues.tsx'
import { SourcesSettings } from '@gouda/plugin-sources/client/SourcesSettings.tsx'
import { linearView } from '@gouda/plugin-linear/client/view.tsx'
import type { LinearIssueSummary } from '@gouda/plugin-linear/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { fakeApi } from './fake-api.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const globex: SourceConnection = { ...acme, id: 'c2', label: 'Linear · Globex' }
const MAPPED: ProjectSource[] = [{ connectionId: 'c1', scopeId: 'team:t-eng' }]
const ITEMS = '/v1/projects/p1/sources/linear/items'
const MINE = '/v1/projects/p1/sources/linear/mine'

function issue(identifier: string, given: Partial<LinearIssueSummary> = {}, connectionId = 'c1'): SourceItem<LinearIssueSummary> {
  const summary: LinearIssueSummary = {
    id: `uuid-${identifier}`,
    identifier,
    title: `Issue ${identifier}`,
    url: `https://linear.app/acme/issue/${identifier}`,
    branchName: identifier.toLowerCase(),
    priority: 0,
    priorityLabel: 'No priority',
    updatedAt: Date.now() - 3_600_000,
    state: { name: 'In Progress', type: 'started', color: '#f2c94c' },
    assignee: null,
    labels: [],
    ...given,
  }
  return { provider: 'linear', connectionId, identifier, title: summary.title, url: summary.url, summary }
}

const list = (items: SourceItem[], failures: SourceItemList['failures'] = []): SourceItemList => ({ items, failures })

const mount = (routes: Record<string, unknown> = {}, selected: SourceItemKey | null = null) => {
  const fake = fakeApi({ '/v1/sources/connections': [acme], '/v1/projects/p1/sources': MAPPED, [ITEMS]: list([]), ...routes })
  const spies = { reconnect: vi.fn(), map: vi.fn(), open: vi.fn(), select: vi.fn(), started: vi.fn() }
  render(() => (
    <IssuesSection
      api={fake.api}
      projectId="p1"
      views={[linearView]}
      selected={selected}
      onSelect={spies.select}
      onReconnect={spies.reconnect}
      onMapSources={spies.map}
      onOpen={spies.open}
      worktree={null}
      onStarted={spies.started}
      onGoToWorktree={() => {}}
      onFail={(error) => { throw error }}
    />
  ))
  return { fake, ...spies }
}

const itemCalls = (fake: ReturnType<typeof fakeApi>) => fake.calls.filter((c) => c.path.startsWith(ITEMS)).map((c) => c.path)

test("lists the project's issues with their state, identifier, priority and assignee", async () => {
  const { open } = mount({
    [ITEMS]: list([
      issue('ENG-4', { title: 'Fix login', priority: 1, priorityLabel: 'Urgent', assignee: 'Ada Lovelace' }),
      issue('ENG-9', { title: 'Tidy footer', state: { name: 'Backlog', type: 'backlog', color: '#bbb' } }),
    ]),
  })
  const rows = await screen.findAllByRole('listitem')
  expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('Fix login'), expect.stringContaining('Tidy footer')])
  expect(within(rows[0]!).getByText('ENG-4')).toBeTruthy()
  expect(within(rows[0]!).getByText('Urgent')).toBeTruthy()
  expect(within(rows[0]!).getByText('Ada Lovelace')).toBeTruthy()
  expect(within(rows[0]!).getByTitle('In Progress')).toBeTruthy()
  expect(within(rows[1]!).getByTitle('Backlog')).toBeTruthy()
  expect(within(rows[1]!).queryByText('No priority')).toBeNull()
  expect(screen.queryByText('Acme')).toBeNull()

  fireEvent.click(within(rows[0]!).getByTitle('Open in Linear'))
  expect(open).toHaveBeenCalledWith('https://linear.app/acme/issue/ENG-4')
})

test('names each workspace only when more than one contributes', async () => {
  mount({
    '/v1/sources/connections': [acme, globex],
    '/v1/projects/p1/sources': [...MAPPED, { connectionId: 'c2', scopeId: 'team:g-eng' }],
    [ITEMS]: list([issue('ENG-42', { title: 'Acme login' }), issue('ENG-42', { title: 'Globex billing' }, 'c2')]),
  })
  const rows = await screen.findAllByRole('listitem')
  expect(within(rows[0]!).getByText('Acme')).toBeTruthy()
  expect(within(rows[1]!).getByText('Globex')).toBeTruthy()
})

test('searching asks the service, and says when nothing matches', async () => {
  const { fake } = mount({ [ITEMS]: list([issue('ENG-1')]), [`${ITEMS}?q=ENG-42`]: list([]) })
  await screen.findByText('Issue ENG-1')
  fireEvent.input(screen.getByPlaceholderText(linearView.searchPlaceholder), { target: { value: ' ENG-42 ' } })
  expect(await screen.findByText('No issues match “ENG-42”.')).toBeTruthy()
  expect(itemCalls(fake)).toEqual([ITEMS, `${ITEMS}?q=ENG-42`])
})

test('with no open issues it says so', async () => {
  mount()
  expect(await screen.findByText('No open issues in the linked Linear projects.')).toBeTruthy()
})

test('a project that maps nothing offers its settings instead of a list', async () => {
  const { fake, map } = mount({ '/v1/projects/p1/sources': [] })
  fireEvent.click(await screen.findByText('Project settings'))
  expect(map).toHaveBeenCalled()
  expect(screen.getByText('No issues linked yet')).toBeTruthy()
  expect(itemCalls(fake)).toEqual([])
})

test('a key Linear turned down shows Reconnect rather than an empty list', async () => {
  const { reconnect } = mount({ [ITEMS]: new ApiError(401, 'needs_auth', 'Linear turned down this key.') })
  expect(await screen.findByText("Couldn't load issues.")).toBeTruthy()
  expect(screen.getByText('Linear turned down this key.')).toBeTruthy()
  expect(screen.queryByText('No open issues in the linked Linear projects.')).toBeNull()
  fireEvent.click(screen.getByText('Reconnect'))
  expect(reconnect).toHaveBeenCalled()
})

test("a workspace that failed is flagged above the others' issues, with Reconnect when its key was turned down", async () => {
  const { fake, reconnect } = mount({
    '/v1/sources/connections': [acme, { ...globex, status: 'needs-auth' }],
    [ITEMS]: list([issue('ENG-1')], [{ connectionId: 'c2', error: 'needs_auth', message: 'Linear turned down this key.' }]),
  })
  expect(await screen.findByText('Issue ENG-1')).toBeTruthy()
  expect(screen.getByText('Linear · Globex needs a new key.')).toBeTruthy()
  fireEvent.click(screen.getByText('Reconnect'))
  expect(reconnect).toHaveBeenCalled()

  fake.routes[ITEMS] = list([issue('ENG-1'), issue('ENG-2', {}, 'c2')])
  fake.emit('sources:connections', [acme, globex])
  expect(await screen.findByText('Issue ENG-2')).toBeTruthy()
  expect(screen.queryByText('Linear · Globex needs a new key.')).toBeNull()
})

test('a failure other than the key offers Try again', async () => {
  const { fake } = mount({ [ITEMS]: new ApiError(502, 'linear_unavailable', "Linear didn't answer. Try again soon.") })
  const retry = await screen.findByText('Try again')
  fake.routes[ITEMS] = list([issue('ENG-1')])
  fireEvent.click(retry)
  expect(await screen.findByText('Issue ENG-1')).toBeTruthy()
})

test('Refresh reads the list again, and window focus does too once 30 seconds have passed', async () => {
  const { fake } = mount({ [ITEMS]: list([issue('ENG-1')]) })
  await screen.findByText('Issue ENG-1')
  fake.routes[ITEMS] = list([issue('ENG-1'), issue('ENG-2')])
  fireEvent.click(screen.getByTitle('Refresh'))
  expect(await screen.findByText('Issue ENG-2')).toBeTruthy()

  fake.routes[ITEMS] = list([issue('ENG-3')])
  window.dispatchEvent(new Event('focus'))
  await Promise.resolve()
  expect(itemCalls(fake)).toHaveLength(2)

  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 30_000)
  window.dispatchEvent(new Event('focus'))
  expect(await screen.findByText('Issue ENG-3')).toBeTruthy()
})

test('mapping changed in Project settings reloads the list, and unmapping leaves it', async () => {
  const { fake } = mount({ [ITEMS]: list([issue('ENG-1')]) })
  await screen.findByText('Issue ENG-1')
  fake.routes[ITEMS] = list([issue('ENG-5')])
  fake.emit('sources:projects', { projectId: 'p1', sources: [...MAPPED, { connectionId: 'c1', scopeId: 'p-web' }] })
  expect(await screen.findByText('Issue ENG-5')).toBeTruthy()

  fake.emit('sources:projects', { projectId: 'other', sources: [] })
  fake.emit('sources:projects', { projectId: 'p1', sources: [] })
  expect(await screen.findByText('No issues linked yet')).toBeTruthy()
})

test('picking an issue selects it by its workspace and identifier, and the selected one is marked', async () => {
  const { select } = mount({
    '/v1/sources/connections': [acme, globex],
    '/v1/projects/p1/sources': [...MAPPED, { connectionId: 'c2', scopeId: 'team:g-eng' }],
    [ITEMS]: list([issue('ENG-42', { title: 'Acme login' }), issue('ENG-42', { title: 'Globex billing' }, 'c2')]),
  }, { provider: 'linear', connectionId: 'c2', identifier: 'ENG-42' })
  const rows = await screen.findAllByRole('listitem')
  expect(rows.map((row) => row.hasAttribute('data-selected'))).toEqual([false, true])

  fireEvent.click(within(rows[0]!).getByText('Acme login'))
  expect(select).toHaveBeenCalledWith({ provider: 'linear', connectionId: 'c1', identifier: 'ENG-42' })
})

const CHOICES = { defaultBranch: 'main', branches: ['main'], freeWorktrees: [], freeBranches: [], projectFolder: { available: false, branch: null } }
const seed = (identifier: string, title: string): SourceSeed => ({
  name: `${identifier} ${title}`,
  branch: `ada/${identifier.toLowerCase()}`,
  prompt: `Work on Linear issue ${identifier}. Its details are in your context; read more with issue_detail.`,
})

test("a row's Start a worktree opens the dialog for that issue", async () => {
  mount({
    [ITEMS]: list([issue('ENG-4', { title: 'Fix login' }), issue('ENG-9', { title: 'Tidy footer' })]),
    '/v1/projects/p1/sources/linear/items/ENG-9/seed?connection=c1': seed('ENG-9', 'Tidy footer'),
    '/v1/projects/p1/worktree-choices': CHOICES,
  })
  const rows = await screen.findAllByRole('listitem')
  fireEvent.click(within(rows[1]!).getByTitle('Start a worktree'))
  const dialog = await screen.findByRole('dialog', { name: 'Start a worktree' })
  await waitFor(() => expect((within(dialog).getByLabelText('Name') as HTMLInputElement).value).toBe('ENG-9 Tidy footer'))
  expect((within(dialog).getByLabelText('Branch') as HTMLInputElement).value).toBe('ada/eng-9')
})

test('starting a worktree from an issue jumps to it, and once it is created starts Claude on the seeded prompt', async () => {
  const made: Worktree = {
    id: 'w-new', projectId: 'p1', name: 'ENG-9 Tidy footer', branch: 'ada/eng-9', path: '/code/eng-9', isPrimary: false, archivedAt: null, prNumber: null,
    provisioning: { status: 'running', log: '' }, origin: { kind: 'issue', provider: 'linear', identifier: 'ENG-9' }, order: 1, createdAt: 1,
  }
  const session: Session = { id: 's-new', worktreeId: 'w-new', title: 'session 1', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }
  localStorage.setItem('gouda.ui', JSON.stringify({ section: 'issues' }))
  const fake = mountShell({
    '/v1/sources/connections': [acme],
    '/v1/projects/p1/sources': MAPPED,
    [MINE]: list([]),
    [ITEMS]: list([issue('ENG-9', { title: 'Tidy footer' })]),
    '/v1/projects/p1/sources/linear/items/ENG-9/seed?connection=c1': seed('ENG-9', 'Tidy footer'),
    '/v1/projects/p1/worktree-choices': CHOICES,
    'POST /v1/projects/p1/sources/linear/items/ENG-9/worktree?connection=c1': made,
    'POST /v1/worktrees/w-new/sessions': session,
    '/v1/sessions/s-new/events': [],
    '/v1/sessions/s-new/commands': [],
  })
  const section = await screen.findByRole('list', { name: 'Linear issues' })
  fireEvent.click(await within(section).findByTitle('Start a worktree'))
  const dialog = await screen.findByRole('dialog', { name: 'Start a worktree' })
  await waitFor(() => expect((within(dialog).getByLabelText('Name') as HTMLInputElement).value).toBe('ENG-9 Tidy footer'))
  fireEvent.click(within(dialog).getByRole('button', { name: 'start' }))
  await waitFor(() => expect(screen.queryByRole('list', { name: 'Linear issues' })).toBeNull())

  fake.routes['/v1/worktrees'] = [...(fake.routes['/v1/worktrees'] as Worktree[]), made]
  fake.emit('worktrees:changed', {})
  expect(await screen.findAllByText('ENG-9 Tidy footer')).not.toHaveLength(0)
  expect(fake.calls.some((c) => c.path === '/v1/worktrees/w-new/sessions')).toBe(false)

  fake.routes['/v1/worktrees'] = (fake.routes['/v1/worktrees'] as Worktree[]).map((w) => (w.id === 'w-new' ? { ...w, provisioning: null } : w))
  fake.emit('worktrees:changed', {})
  await waitFor(() => expect(fake.calls.filter((c) => c.method === 'POST' && c.path === '/v1/sessions/s-new/prompt')).toEqual([
    { method: 'POST', path: '/v1/sessions/s-new/prompt', body: { text: 'Work on Linear issue ENG-9. Its details are in your context; read more with issue_detail.' } },
  ]))
  expect(fake.calls.filter((c) => c.path === '/v1/worktrees/w-new/sessions')).toHaveLength(1)
})

const mountMine = (routes: Record<string, unknown> = {}, selected: SourceItemKey | null = null) => {
  const fake = fakeApi({ '/v1/sources/connections': [acme], '/v1/projects/p1/sources': MAPPED, [MINE]: list([]), ...routes })
  const spies = { reconnect: vi.fn(), map: vi.fn(), select: vi.fn() }
  render(() => (
    <MyIssues api={fake.api} projectId="p1" view={linearView} selected={selected} onSelect={spies.select} onReconnect={spies.reconnect} onMapSources={spies.map} />
  ))
  return { fake, ...spies }
}

test('my issues list what Linear assigns me, marking the selected one, and picking one selects it', async () => {
  const { fake, select } = mountMine({
    [MINE]: list([issue('ENG-4', { title: 'Fix login', priority: 1, priorityLabel: 'Urgent' }), issue('ENG-9', { title: 'Tidy footer' })]),
  }, { provider: 'linear', connectionId: 'c1', identifier: 'ENG-9' })
  const assigned = await screen.findByRole('list', { name: 'Assigned to you' })
  const rows = within(assigned).getAllByRole('listitem')
  expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('Fix login'), expect.stringContaining('Tidy footer')])
  expect(within(rows[0]!).getByText('Urgent')).toBeTruthy()
  expect(rows.map((row) => row.hasAttribute('data-selected'))).toEqual([false, true])

  fireEvent.click(within(rows[0]!).getByText('Fix login'))
  expect(select).toHaveBeenCalledWith({ provider: 'linear', connectionId: 'c1', identifier: 'ENG-4' })
  expect(fake.calls.filter((c) => c.path.startsWith(ITEMS))).toEqual([])
})

test('with nothing assigned, my issues say so', async () => {
  mountMine()
  expect(await screen.findByText('Nothing open is assigned to you in Linear.')).toBeTruthy()
})

test('my issues offer Project settings when the project maps no Linear scope', async () => {
  const { fake, map } = mountMine({ '/v1/projects/p1/sources': [] })
  fireEvent.click(await screen.findByText('Project settings'))
  expect(map).toHaveBeenCalled()
  expect(fake.calls.filter((c) => c.path.startsWith(MINE))).toEqual([])
})

test('my issues show Reconnect for a turned-down key, Try again for other failures, and flag a workspace that failed', async () => {
  const { reconnect } = mountMine({ [MINE]: new ApiError(401, 'needs_auth', 'Linear turned down this key.') })
  expect(await screen.findByText('Linear turned down this key.')).toBeTruthy()
  fireEvent.click(screen.getByText('Reconnect'))
  expect(reconnect).toHaveBeenCalled()
  cleanup()

  const { fake } = mountMine({ '/v1/sources/connections': [acme, globex], [MINE]: new ApiError(502, 'linear_unavailable', "Linear didn't answer. Try again soon.") })
  const retry = await screen.findByText('Try again')
  fake.routes[MINE] = list([issue('ENG-1')], [{ connectionId: 'c2', error: 'linear_unavailable', message: "Linear didn't answer. Try again soon." }])
  fireEvent.click(retry)
  expect(await screen.findByText('Issue ENG-1')).toBeTruthy()
  expect(screen.getByText("Couldn't load Linear · Globex.")).toBeTruthy()
})

test('mapping changed in Project settings reloads my issues', async () => {
  const { fake } = mountMine({ [MINE]: list([issue('ENG-1')]) })
  await screen.findByText('Issue ENG-1')
  fake.routes[MINE] = list([issue('ENG-5')])
  fake.emit('sources:projects', { projectId: 'p1', sources: [...MAPPED, { connectionId: 'c1', scopeId: 'p-web' }] })
  expect(await screen.findByText('Issue ENG-5')).toBeTruthy()
})

test('the sidebar Issues segment lists my assigned issues and opens the Issues section on the picked one', async () => {
  const fake = mountShell({
    '/v1/sources/connections': [acme],
    '/v1/projects/p1/sources': MAPPED,
    [MINE]: list([issue('ENG-4', { title: 'Fix login' }), issue('ENG-9', { title: 'Tidy footer' })]),
    [ITEMS]: list([issue('ENG-1', { title: 'Someone else' }), issue('ENG-9', { title: 'Tidy footer' })]),
  })
  expect((await screen.findAllByRole('tab')).map((tab) => tab.textContent)).toEqual(['My Work', 'Reviews', 'Issues'])
  fireEvent.click(screen.getByRole('tab', { name: 'Issues' }))
  const assigned = await screen.findByRole('list', { name: 'Assigned to you' })
  await waitFor(() => expect(within(assigned).getAllByRole('listitem')).toHaveLength(2))

  fireEvent.click(within(assigned).getByText('Tidy footer'))
  const section = await screen.findByRole('list', { name: 'Linear issues' })
  await waitFor(() => expect(within(section).getAllByRole('listitem')).toHaveLength(2))
  expect(within(section).getAllByRole('listitem').map((row) => row.hasAttribute('data-selected'))).toEqual([false, true])
  expect(within(assigned).getAllByRole('listitem').map((row) => row.hasAttribute('data-selected'))).toEqual([false, true])
  expect(fake.calls.filter((c) => c.path === MINE)).toHaveLength(1)
})

const mountSettings = (routes: Record<string, unknown> = {}) => {
  const fake = fakeApi({
    '/v1/sources/connections': [acme, globex],
    '/v1/projects/p1/sources': MAPPED,
    '/v1/sources/connections/c1/scopes': [{ id: 'team:t-eng', label: 'Engineering (team)' }, { id: 'p-web', label: 'Website' }],
    '/v1/sources/connections/c2/scopes': [{ id: 'team:g-eng', label: 'Engineering (team)' }],
    ...routes,
  })
  let save: (() => Promise<boolean>) | undefined
  render(() => <SourcesSettings api={fake.api} projectId="p1" register={(s) => (save = s)} />)
  return { fake, save: () => save!() }
}

const checkbox = (name: string, box: HTMLElement) => within(box).getByLabelText(name) as HTMLInputElement

test("Project settings lists each connection's teams and projects, with the mapped ones ticked", async () => {
  mountSettings()
  await screen.findByText('Website')
  const acmeBox = screen.getByText('Linear · Acme').parentElement!
  const globexBox = screen.getByText('Linear · Globex').parentElement!
  expect(checkbox('Engineering (team)', acmeBox).checked).toBe(true)
  expect(checkbox('Website', acmeBox).checked).toBe(false)
  expect(checkbox('Engineering (team)', globexBox).checked).toBe(false)
})

test('saving sends the mapping only when it changed', async () => {
  const sent: unknown[] = []
  const { fake, save } = mountSettings({ 'PUT /v1/projects/p1/sources': (body: { sources: ProjectSource[] }) => (sent.push(body), body.sources) })
  await screen.findByText('Website')
  expect(await save()).toBe(true)
  expect(fake.calls.some((c) => c.method === 'PUT')).toBe(false)

  fireEvent.click(checkbox('Website', screen.getByText('Linear · Acme').parentElement!))
  fireEvent.click(checkbox('Engineering (team)', screen.getByText('Linear · Globex').parentElement!))
  fireEvent.click(checkbox('Engineering (team)', screen.getByText('Linear · Acme').parentElement!))
  expect(await save()).toBe(true)
  expect(sent).toEqual([{ sources: [{ connectionId: 'c1', scopeId: 'p-web' }, { connectionId: 'c2', scopeId: 'team:g-eng' }] }])
})

test('a refused save keeps the dialog open with the reason', async () => {
  const { save } = mountSettings({ 'PUT /v1/projects/p1/sources': new ApiError(400, 'unknown_connection', 'That connection is gone. Reopen Project settings.') })
  await screen.findByText('Website')
  fireEvent.click(checkbox('Website', screen.getByText('Linear · Acme').parentElement!))
  expect(await save()).toBe(false)
  expect(screen.getByText('That connection is gone. Reopen Project settings.')).toBeTruthy()
})

test("a connection whose teams can't be read says why, and keeps its mapping", async () => {
  const sent: unknown[] = []
  const { save } = mountSettings({
    '/v1/sources/connections/c1/scopes': new ApiError(401, 'needs_auth', 'Linear turned down this key.'),
    'PUT /v1/projects/p1/sources': (body: { sources: ProjectSource[] }) => (sent.push(body), body.sources),
  })
  expect(await screen.findByText('Linear turned down this key.')).toBeTruthy()
  fireEvent.click(checkbox('Engineering (team)', screen.getByText('Linear · Globex').parentElement!))
  await save()
  expect(sent).toEqual([{ sources: [...MAPPED, { connectionId: 'c2', scopeId: 'team:g-eng' }] }])
})

test('with nothing connected it points at Settings', async () => {
  mountSettings({ '/v1/sources/connections': [] })
  expect(await screen.findByText('Connect Linear or Rollbar in Settings to show issues here.')).toBeTruthy()
})
