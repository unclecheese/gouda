import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, expect, test, vi } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { CachedSourceDetail, ProjectSource, SourceConnection, SourceItemKey, SourceLink, SourceSeed } from '@gouda/plugin-sources/contract.ts'
import { IssuesSection } from '@gouda/plugin-sources/client/IssuesSection.tsx'
import { linearView } from '@gouda/plugin-linear/client/view.tsx'
import type { LinearIssueDetail, LinearIssueSummary } from '@gouda/plugin-linear/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { fakeApi } from './fake-api.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const MAPPED: ProjectSource[] = [{ connectionId: 'c1', scopeId: 'team:t-eng' }]
const ITEMS = '/v1/projects/p1/sources/linear/items'
const DETAIL = '/v1/sources/linear/items/ENG-42?connection=c1'
const REFRESH = `${DETAIL}&refresh=1`
const COMMENTS = '/v1/sources/linear/items/ENG-42/comments?connection=c1'
const KEY: SourceItemKey = { provider: 'linear', connectionId: 'c1', identifier: 'ENG-42' }
const HOUR = 3_600_000

const SUMMARY: LinearIssueSummary = {
  id: 'uuid-ENG-42',
  identifier: 'ENG-42',
  title: 'Fix login',
  url: 'https://linear.app/acme/issue/ENG-42',
  branchName: 'ada/eng-42-fix-login',
  priority: 2,
  priorityLabel: 'High',
  updatedAt: Date.now() - HOUR,
  state: { name: 'In Progress', type: 'started', color: '#f2c94c' },
  assignee: 'Ada Lovelace',
  labels: [{ name: 'Bug', color: '#f00' }],
}

function detail(given: Partial<LinearIssueDetail> = {}, cached: Partial<Pick<CachedSourceDetail, 'fetchedAt' | 'stale'>> = {}): CachedSourceDetail<LinearIssueDetail, LinearIssueSummary> {
  const issue: LinearIssueDetail = {
    ...SUMMARY,
    description: 'Logins fail on **Safari**. See [the report](https://example.com/report).',
    createdAt: Date.now() - 48 * HOUR,
    creator: 'Grace Hopper',
    estimate: 3,
    dueDate: null,
    team: { key: 'ENG', name: 'Engineering' },
    project: 'Website',
    scopeIds: ['team:t-eng', 'p-web'],
    cycle: null,
    attachments: [{ id: 'a1', title: 'PR #12', subtitle: 'Open', url: 'https://github.com/acme/web/pull/12', source: 'github' }],
    parent: { identifier: 'ENG-40', title: 'Login epic', state: { name: 'In Progress', type: 'started', color: '#f2c94c' } },
    children: [
      { identifier: 'ENG-43', title: 'Write tests', state: { name: 'Done', type: 'completed', color: '#5e6ad2' } },
      { identifier: 'ENG-44', title: 'Ship it', state: { name: 'Todo', type: 'unstarted', color: '#bbb' } },
    ],
    relations: [{ id: 'r1', label: 'Blocked by', issue: { identifier: 'ENG-30', title: 'Auth service', state: null } }],
    comments: [
      { id: 'k1', author: 'Grace Hopper', body: 'Seen on Safari 18', createdAt: Date.now() - 3 * HOUR, parentId: null },
      { id: 'k2', author: 'Ada Lovelace', body: 'On it', createdAt: Date.now() - 2 * HOUR, parentId: 'k1' },
    ],
    activity: [
      { id: 'created', kind: 'created', actor: 'Grace Hopper', text: 'created the issue', createdAt: Date.now() - 48 * HOUR, color: null },
      { id: 'h1:1', kind: 'state', actor: 'Ada Lovelace', text: 'moved from Todo to In Progress', createdAt: Date.now() - HOUR, color: '#f2c94c' },
    ],
    ...given,
  }
  return {
    provider: 'linear', connectionId: 'c1', identifier: 'ENG-42', title: issue.title, url: issue.url,
    summary: SUMMARY, detail: issue, fetchedAt: Date.now(), stale: null, ...cached,
  }
}

const listed = { provider: 'linear', connectionId: 'c1', identifier: 'ENG-42', title: SUMMARY.title, url: SUMMARY.url, summary: SUMMARY }

const mount = (routes: Record<string, unknown> = {}, selected: SourceItemKey | null = KEY, worktree: { id: string; name: string } | null = null) => {
  const fake = fakeApi({
    '/v1/sources/connections': [acme],
    '/v1/projects/p1/sources': MAPPED,
    [ITEMS]: { items: [listed], failures: [] },
    [DETAIL]: detail(),
    ...routes,
  })
  const [chosen, setChosen] = createSignal<SourceItemKey | null>(selected)
  const spies = { reconnect: vi.fn(), open: vi.fn(), select: vi.fn((key: SourceItemKey) => setChosen(key)), started: vi.fn(), goTo: vi.fn(), fail: vi.fn() }
  render(() => (
    <IssuesSection
      api={fake.api}
      projectId="p1"
      views={[linearView]}
      selected={chosen()}
      onSelect={spies.select}
      onReconnect={spies.reconnect}
      onMapSources={() => {}}
      onOpen={spies.open}
      worktree={worktree}
      onStarted={spies.started}
      onGoToWorktree={spies.goTo}
      onFail={spies.fail}
    />
  ))
  return { fake, ...spies }
}

const tab = (name: RegExp) => screen.getByRole('tab', { name })
const detailPane = () => screen.getByRole('article')

test('picking an issue opens it beside the list, with its state and priority in the header', async () => {
  const { fake, select } = mount({}, null)
  expect(await screen.findByText('Choose an issue')).toBeTruthy()
  fireEvent.click(await screen.findByText('Fix login'))
  expect(select).toHaveBeenCalledWith(KEY)
  const pane = await screen.findByRole('article', { name: 'ENG-42 Fix login' })
  expect(within(pane).getByRole('heading', { name: 'Fix login' })).toBeTruthy()
  expect(within(pane).getByText('In Progress')).toBeTruthy()
  expect(within(pane).getByText('High')).toBeTruthy()
  expect(screen.getAllByRole('listitem')[0]!.hasAttribute('data-selected')).toBe(true)
  expect(fake.calls.filter((c) => c.path.startsWith('/v1/sources/linear/items/')).map((c) => c.path)).toEqual([DETAIL])
})

test('Overview shows the description, the branch to copy, facts, links, relations, parent and sub-issues', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  const { open, select } = mount()
  const pane = await screen.findByRole('article')
  expect(tab(/Overview/).getAttribute('aria-selected')).toBe('true')
  expect(within(pane).getByText('Safari').tagName).toBe('STRONG')
  expect(within(pane).getByText('Bug')).toBeTruthy()
  expect(within(pane).getByText('ada/eng-42-fix-login')).toBeTruthy()
  fireEvent.click(within(pane).getByTitle('Copy the branch name'))
  expect(writeText).toHaveBeenCalledWith('ada/eng-42-fix-login')
  fireEvent.click(within(pane).getByTitle('Copy link'))
  expect(writeText).toHaveBeenCalledWith('https://linear.app/acme/issue/ENG-42')

  expect(within(pane).getByText('Assignee')).toBeTruthy()
  expect(within(pane).getByText(/^Grace Hopper/)).toBeTruthy()
  expect(within(pane).getByText('3 points')).toBeTruthy()
  expect(within(pane).getByText('Engineering')).toBeTruthy()
  expect(within(pane).getByText('Website')).toBeTruthy()

  fireEvent.click(within(within(pane).getByRole('region', { name: 'Links' })).getByText('PR #12'))
  expect(open).toHaveBeenCalledWith('https://github.com/acme/web/pull/12')
  expect(within(within(pane).getByRole('region', { name: 'Relations' })).getByText('Blocked by')).toBeTruthy()
  expect(within(within(pane).getByRole('region', { name: 'Parent' })).getByText('Login epic')).toBeTruthy()
  const subIssues = within(pane).getByRole('region', { name: 'Sub-issues' })
  expect(within(subIssues).getByText('1 of 2 done')).toBeTruthy()

  fireEvent.click(within(subIssues).getByText('Ship it'))
  expect(select).toHaveBeenLastCalledWith({ ...KEY, identifier: 'ENG-44' })
})

test('the description is drawn safely: no script or handlers, images as links, and links open outside', async () => {
  const { open } = mount({
    [DETAIL]: detail({
      description: 'Before <script>window.hacked = true</script><img src="x" onerror="window.hacked = true">\n\n![the screenshot](https://uploads.linear.app/shot.png)\n\n<a href="javascript:alert(1)">bad</a>\n\n<table><tr><td background="https://tracker.example/pixel.gif">cell</td></tr></table><video poster="https://tracker.example/poster.png"></video>',
    }),
  })
  const pane = await screen.findByRole('article')
  await within(pane).findByText(/Before/)
  expect(pane.querySelector('script')).toBeNull()
  expect(pane.querySelector('img')).toBeNull()
  expect(pane.querySelector('[onerror]')).toBeNull()
  expect(pane.querySelector('[background], [poster]')).toBeNull()
  expect(pane.innerHTML).not.toContain('tracker.example')
  expect((window as { hacked?: boolean }).hacked).toBeUndefined()

  const shot = within(pane).getByText('the screenshot')
  expect(shot.tagName).toBe('A')
  fireEvent.click(shot)
  expect(open).toHaveBeenCalledWith('https://uploads.linear.app/shot.png')

  fireEvent.click(within(pane).getByText('bad'))
  expect(open).toHaveBeenCalledTimes(1)
})

test('with no description it says so', async () => {
  mount({ [DETAIL]: detail({ description: null }) })
  expect(await screen.findByText('No description.')).toBeTruthy()
})

test('Activity lists each change, oldest first, with who made it', async () => {
  mount()
  await screen.findByRole('article')
  fireEvent.click(tab(/Activity/))
  const rows = within(screen.getByRole('list', { name: 'Activity' })).getAllByRole('listitem')
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining('Grace Hopper created the issue'),
    expect.stringContaining('Ada Lovelace moved from Todo to In Progress'),
  ])
})

test('Comments shows each thread with its replies, and a comment is posted and shown', async () => {
  const sent: unknown[] = []
  const posted = detail({ comments: [...detail().detail.comments, { id: 'k3', author: 'Ada Lovelace', body: 'Fixed in #12', createdAt: Date.now(), parentId: null }] })
  const { fake } = mount({ [`POST ${COMMENTS}`]: (body: unknown) => (sent.push(body), posted) })
  await screen.findByRole('article')
  fireEvent.click(tab(/Comments \(2\)/))
  const threads = within(screen.getByRole('list', { name: 'Comments' })).getAllByRole('listitem').filter((li) => li.classList.contains('lin-thread'))
  expect(threads).toHaveLength(1)
  expect(within(threads[0]!).getByText('Seen on Safari 18')).toBeTruthy()
  expect(within(threads[0]!).getByText('On it')).toBeTruthy()

  const box = screen.getByPlaceholderText('Leave a comment…') as HTMLTextAreaElement
  fireEvent.input(box, { target: { value: ' Fixed in #12 ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
  expect(await screen.findByText('Fixed in #12')).toBeTruthy()
  expect(sent).toEqual([{ body: 'Fixed in #12' }])
  expect(box.value).toBe('')
  expect(tab(/Comments \(3\)/)).toBeTruthy()
  expect(fake.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([COMMENTS])
})

test('a reply is posted under its comment', async () => {
  const sent: unknown[] = []
  mount({ [`POST ${COMMENTS}`]: (body: unknown) => (sent.push(body), detail()) })
  await screen.findByRole('article')
  fireEvent.click(tab(/Comments/))
  fireEvent.click(screen.getByRole('button', { name: 'Reply' }))
  expect(screen.queryByPlaceholderText('Leave a comment…')).toBeNull()
  fireEvent.input(screen.getByPlaceholderText('Write a reply…'), { target: { value: 'Agreed' } })
  fireEvent.click(screen.getAllByRole('button', { name: 'Reply' }).at(-1)!)
  await screen.findByPlaceholderText('Leave a comment…')
  expect(sent).toEqual([{ body: 'Agreed', parentId: 'k1' }])
  expect(screen.queryByPlaceholderText('Write a reply…')).toBeNull()
})

test('a comment Linear refused keeps what was written and says why', async () => {
  mount({ [`POST ${COMMENTS}`]: new ApiError(502, 'linear_unavailable', "Linear didn't answer. Try again soon.") })
  await screen.findByRole('article')
  fireEvent.click(tab(/Comments/))
  const box = screen.getByPlaceholderText('Leave a comment…') as HTMLTextAreaElement
  fireEvent.input(box, { target: { value: 'Hello' } })
  fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
  expect(await screen.findByText("Linear didn't answer. Try again soon.")).toBeTruthy()
  expect(box.value).toBe('Hello')
})

test('Refresh reads the issue again, and a failed refresh keeps the last data and says so', async () => {
  const { fake } = mount({ [REFRESH]: detail({ title: 'Fix login on Safari' }) })
  const pane = await screen.findByRole('article')
  fireEvent.click(within(pane).getByTitle('Refresh issue'))
  expect(await within(pane).findByRole('heading', { name: 'Fix login on Safari' })).toBeTruthy()

  fake.routes[REFRESH] = detail({ title: 'Fix login on Safari' }, { stale: { error: 'linear_unavailable', message: "Linear didn't answer. Try again soon." } })
  fireEvent.click(within(pane).getByTitle('Refresh issue'))
  expect(await screen.findByText("Couldn't refresh this issue. Showing the last data we got.")).toBeTruthy()
  expect(screen.getByText("Linear didn't answer. Try again soon.")).toBeTruthy()

  fake.routes[REFRESH] = new ApiError(401, 'needs_auth', 'Linear turned down this key.')
  fireEvent.click(within(pane).getByTitle('Refresh issue'))
  expect(await screen.findByText('Linear turned down this key.')).toBeTruthy()
  expect(within(detailPane()).getByRole('heading', { name: 'Fix login on Safari' })).toBeTruthy()
  expect(within(detailPane()).getByText('Reconnect')).toBeTruthy()
})

test("an issue that can't be loaded offers Try again", async () => {
  const { fake } = mount({ [DETAIL]: new ApiError(404, 'not_found', 'Item not found.') })
  expect(await screen.findByText("Couldn't load this issue.")).toBeTruthy()
  fake.routes[REFRESH] = detail()
  fireEvent.click(screen.getByText('Try again'))
  expect(await screen.findByRole('article')).toBeTruthy()
})

const SEED_PATH = '/v1/projects/p1/sources/linear/items/ENG-42/seed?connection=c1'
const START = '/v1/projects/p1/sources/linear/items/ENG-42/worktree?connection=c1'
const PROMPT = 'Work on Linear issue ENG-42. Its details are in your context; read more with issue_detail.'
const SEED: SourceSeed = { name: 'ENG-42 Fix login', branch: 'ada/eng-42-fix-login', prompt: PROMPT }
const CHOICES = { defaultBranch: 'main', branches: ['develop', 'main'], freeWorktrees: [], freeBranches: [], projectFolder: { available: false, branch: null } }
const MADE: Worktree = {
  id: 'w-new', projectId: 'p1', name: 'ENG-42 Fix login', branch: 'ada/eng-42-fix-login', path: '/code/eng-42', isPrimary: false, archivedAt: null, prNumber: null,
  provisioning: { status: 'running', log: '' }, origin: { kind: 'issue', provider: 'linear', identifier: 'ENG-42' }, order: 0, createdAt: 0,
}

const openStart = async () => {
  fireEvent.click(await within(await screen.findByRole('article')).findByRole('button', { name: 'Start a worktree' }))
  const dialog = await screen.findByRole('dialog', { name: 'Start a worktree' })
  const field = (label: string) => within(dialog).getByLabelText(label) as HTMLInputElement
  await waitFor(() => expect(field('Name').value).toBe('ENG-42 Fix login'))
  return { dialog, field }
}

test("Start a worktree in the header fills in the issue's name and branch on the default base with Ask Claude ticked, and hands on the worktree and the prompt", async () => {
  const sent: unknown[] = []
  const { started } = mount({ [SEED_PATH]: SEED, '/v1/projects/p1/worktree-choices': CHOICES, [`POST ${START}`]: (body: unknown) => (sent.push(body), MADE) })
  const { dialog, field } = await openStart()
  expect(field('Branch').value).toBe('ada/eng-42-fix-login')
  await waitFor(() => expect((within(dialog).getByLabelText('Base') as HTMLSelectElement).value).toBe('main'))
  expect(field('Ask Claude to start').checked).toBe(true)

  fireEvent.click(within(dialog).getByRole('button', { name: 'start' }))
  await waitFor(() => expect(started).toHaveBeenCalledWith(MADE, PROMPT))
  expect(sent).toEqual([{ name: 'ENG-42 Fix login', branch: 'ada/eng-42-fix-login', base: 'main' }])
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('what is typed in the dialog is sent, and with Ask Claude unticked no prompt is handed on', async () => {
  const sent: unknown[] = []
  const { started } = mount({ [SEED_PATH]: SEED, '/v1/projects/p1/worktree-choices': CHOICES, [`POST ${START}`]: (body: unknown) => (sent.push(body), MADE) })
  const { dialog, field } = await openStart()
  fireEvent.input(field('Name'), { target: { value: 'Login fix' } })
  fireEvent.input(field('Branch'), { target: { value: 'fix/login' } })
  fireEvent.change(within(dialog).getByLabelText('Base'), { target: { value: 'develop' } })
  fireEvent.click(field('Ask Claude to start'))
  fireEvent.click(within(dialog).getByRole('button', { name: 'start' }))
  await waitFor(() => expect(started).toHaveBeenCalledWith(MADE, null))
  expect(sent).toEqual([{ name: 'Login fix', branch: 'fix/login', base: 'develop' }])
})

test('an issue already being worked on says where, and offers Go to worktree', async () => {
  const held = new ApiError(409, 'item_has_worktree', 'ENG-42 is already being worked on in ENG-42 Fix login.', { worktreeId: 'w-old' })
  const { started, goTo } = mount({ [SEED_PATH]: SEED, '/v1/projects/p1/worktree-choices': CHOICES, [`POST ${START}`]: held })
  const { dialog } = await openStart()
  fireEvent.click(within(dialog).getByRole('button', { name: 'start' }))
  expect(await within(dialog).findByText('ENG-42 is already being worked on in ENG-42 Fix login.')).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Go to worktree' }))
  expect(goTo).toHaveBeenCalledWith('w-old')
  expect(started).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('Link to this worktree links the issue to the worktree on screen, which then says so and offers to unlink', async () => {
  const LINKS = '/v1/worktrees/w1/links'
  const link: SourceLink = { ...KEY, worktreeId: 'w1', title: 'Fix login', url: SUMMARY.url, linkedAt: 1 }
  const sent: unknown[] = []
  const { fake } = mount({ [LINKS]: [], [`POST ${LINKS}`]: (body: unknown) => (sent.push(body), [link]), [`DELETE ${LINKS}?provider=linear&connection=c1&identifier=ENG-42`]: [] }, KEY, { id: 'w1', name: 'Feature' })
  const pane = await screen.findByRole('article')
  fireEvent.click(await within(pane).findByRole('button', { name: 'Link to this worktree' }))
  expect(await within(pane).findByText('Linked to Feature')).toBeTruthy()
  expect(sent).toEqual([KEY])

  fireEvent.click(within(pane).getByTitle('Unlink from this worktree'))
  expect(await within(pane).findByRole('button', { name: 'Link to this worktree' })).toBeTruthy()
  expect(fake.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([`${LINKS}?provider=linear&connection=c1&identifier=ENG-42`])

  fake.emit('sources:links', { worktreeId: 'w1', links: [link] })
  expect(await within(pane).findByText('Linked to Feature')).toBeTruthy()
})

test('with no worktree on screen there is nothing to link to', async () => {
  mount()
  const pane = await screen.findByRole('article')
  expect(within(pane).getByRole('button', { name: 'Start a worktree' })).toBeTruthy()
  expect(within(pane).queryByRole('button', { name: 'Link to this worktree' })).toBeNull()
})

test('an issue opened in a project that maps no Linear, as from a pull request, still shows, with nothing to start or link', async () => {
  mount({ '/v1/projects/p1/sources': [], '/v1/worktrees/w1/links': [] }, KEY, { id: 'w1', name: 'Feature' })

  const pane = await screen.findByRole('article')
  expect(within(pane).getByText('Fix login')).toBeTruthy()
  expect(within(pane).queryByRole('button', { name: 'Start a worktree' })).toBeNull()
  expect(within(pane).queryByRole('button', { name: 'Link to this worktree' })).toBeNull()
  expect(screen.queryByText('No issues linked yet')).toBeNull()
})

test('an issue from a workspace the project doesn’t map shows with nothing to start or link', async () => {
  const other = { ...KEY, connectionId: 'c2' }
  mount({
    '/v1/sources/connections': [acme, { ...acme, id: 'c2', label: 'Linear · Globex' }],
    '/v1/sources/linear/items/ENG-42?connection=c2': { ...detail(), connectionId: 'c2' },
    '/v1/worktrees/w1/links': [],
  }, other, { id: 'w1', name: 'Feature' })

  const pane = await screen.findByRole('article')
  expect(within(pane).queryByRole('button', { name: 'Start a worktree' })).toBeNull()
  expect(within(pane).queryByRole('button', { name: 'Link to this worktree' })).toBeNull()
})
