import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, expect, test, vi } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { DEFAULT_ISSUE_DETECTION, type CachedSourceDetail, type ProjectSource, type SourceConnection, type SourceItem, type SourceItemKey, type SourceProviderInfo, type SourceSeed } from '@gouda/plugin-sources/contract.ts'
import { IssuesSection } from '@gouda/plugin-sources/client/IssuesSection.tsx'
import { SourcesSettings } from '@gouda/plugin-sources/client/SourcesSettings.tsx'
import { linearView } from '@gouda/plugin-linear/client/view.tsx'
import { rollbarView } from '@gouda/plugin-rollbar/client/view.tsx'
import type { RollbarItemDetail, RollbarItemSummary, RollbarOccurrence } from '@gouda/plugin-rollbar/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { fakeApi } from './fake-api.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const HOUR = 3_600_000
const web: SourceConnection = { id: 'r1', provider: 'rollbar', label: 'Rollbar · web', account: 'web', status: 'connected', createdAt: 1 }
const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 0 }
const MAPPED: ProjectSource[] = [{ connectionId: 'r1', scopeId: '77' }]
const ITEMS = '/v1/projects/p1/sources/rollbar/items'
const DETAIL = '/v1/sources/rollbar/items/%23142?connection=r1'
const PART = '/v1/sources/rollbar/items/%23142/parts/554?connection=r1'
const KEY: SourceItemKey = { provider: 'rollbar', connectionId: 'r1', identifier: '#142' }

const SUMMARY: RollbarItemSummary = {
  id: '9001',
  counter: 142,
  title: 'TypeError: token is null',
  level: 'error',
  environment: 'production',
  status: 'active',
  totalOccurrences: 1234,
  firstOccurrenceAt: Date.now() - 48 * HOUR,
  lastOccurrenceAt: Date.now() - 2 * HOUR,
  framework: 'node',
}

const listed = (summary: RollbarItemSummary = SUMMARY): SourceItem<RollbarItemSummary> => ({
  provider: 'rollbar', connectionId: 'r1', identifier: `#${summary.counter}`, title: summary.title, url: `https://rollbar.com/item/${summary.id}/`, summary,
})

const NEWEST: RollbarOccurrence = {
  id: '555',
  occurredAt: Date.now() - 2 * HOUR,
  url: 'https://rollbar.com/occurrence/uuid/?uuid=aaaa',
  kind: 'trace',
  exceptionClass: 'TypeError',
  message: 'token is null',
  frames: [
    { filename: 'node_modules/express/lib/router.js', line: 280, column: null, method: 'handle', code: [], inProject: false },
    { filename: 'src/auth/session.ts', line: 84, column: 12, method: 'readSession', code: [{ line: 83, text: 'const s = load()' }, { line: 84, text: 'return s.token' }], inProject: true },
  ],
  request: { method: 'POST', url: 'https://app.example.test/api/login' },
  context: 'auth#login',
  environment: 'production',
  codeVersion: 'aabbcc1',
  platform: 'linux',
  language: 'javascript',
  framework: 'node',
  server: { host: 'api-2', branch: 'main' },
  person: 'jo',
  truncated: false,
}

const OLDER: RollbarOccurrence = {
  ...NEWEST,
  id: '554',
  occurredAt: Date.now() - 5 * HOUR,
  message: 'token is undefined',
  frames: [{ filename: 'src/auth/session.ts', line: 80, column: null, method: 'readSession', code: [], inProject: true }],
  request: { method: 'GET', url: 'https://app.example.test/login' },
  environment: 'staging',
  codeVersion: 'aabbcc0',
  person: 'sam',
}

const summaryOf = ({ id, occurredAt, url, kind, exceptionClass, message, request, environment, codeVersion, person }: RollbarOccurrence) =>
  ({ id, occurredAt, url, kind, exceptionClass, message, request, environment, codeVersion, person })

function detail(given: Partial<RollbarItemDetail> = {}): CachedSourceDetail<RollbarItemDetail, RollbarItemSummary> {
  const error: RollbarItemDetail = { ...SUMMARY, assignedTo: null, resolvedInVersion: null, occurrences: [summaryOf(NEWEST), summaryOf(OLDER)], newest: NEWEST, ...given }
  return { ...listed(), detail: error, fetchedAt: Date.now(), stale: null }
}

const mount = (routes: Record<string, unknown> = {}, selected: SourceItemKey | null = KEY, views = [rollbarView]) => {
  const fake = fakeApi({
    '/v1/sources/connections': [web],
    '/v1/projects/p1/sources': MAPPED,
    [ITEMS]: { items: [listed()], failures: [] },
    [DETAIL]: detail(),
    ...routes,
  })
  const [chosen, setChosen] = createSignal<SourceItemKey | null>(selected)
  const spies = { select: vi.fn((key: SourceItemKey) => setChosen(key)), started: vi.fn(), open: vi.fn() }
  render(() => (
    <IssuesSection
      api={fake.api}
      projectId="p1"
      views={views}
      selected={chosen()}
      onSelect={spies.select}
      onReconnect={() => {}}
      onMapSources={() => {}}
      onOpen={spies.open}
      worktree={null}
      onStarted={spies.started}
      onGoToWorktree={() => {}}
      onFail={(error) => { throw error }}
    />
  ))
  return { fake, ...spies }
}

const article = () => screen.findByRole('article', { name: '#142 TypeError: token is null' })

test("the Rollbar list shows each active error's severity, title, counter, environment, occurrences and last seen", async () => {
  mount({ [ITEMS]: { items: [listed(), listed({ ...SUMMARY, id: '9002', counter: 7, title: 'Disk almost full', level: 'warning', environment: null, totalOccurrences: 1 })], failures: [] } }, null)
  const list = await screen.findByRole('list', { name: 'Rollbar issues' })
  const [first, second] = within(list).getAllByRole('listitem')
  expect(within(first!).getByText('Error')).toBeTruthy()
  expect(within(first!).getByText('TypeError: token is null')).toBeTruthy()
  expect(within(first!).getByText('#142')).toBeTruthy()
  expect(within(first!).getByText('production')).toBeTruthy()
  expect(within(first!).getByText('1,234 occurrences')).toBeTruthy()
  expect(within(first!).getByText('2h ago')).toBeTruthy()
  expect(within(second!).getByText('Warning')).toBeTruthy()
  expect(within(second!).getByText('1 occurrence')).toBeTruthy()
  expect(screen.getByPlaceholderText('Search by title, or #142')).toBeTruthy()
})

test('with no active errors it says so', async () => {
  mount({ [ITEMS]: { items: [], failures: [] } }, null)
  expect(await screen.findByText('No active errors in the linked Rollbar projects.')).toBeTruthy()
})

test('a project mapping Linear and Rollbar switches between them', async () => {
  mount({
    '/v1/sources/connections': [acme, web],
    '/v1/projects/p1/sources': [{ connectionId: 'c1', scopeId: 'team:t-eng' }, ...MAPPED],
    '/v1/projects/p1/sources/linear/items': { items: [], failures: [] },
  }, null, [linearView, rollbarView])
  expect(await screen.findByText('No open issues in the linked Linear projects.')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: 'Rollbar' }))
  expect(await screen.findByText('TypeError: token is null')).toBeTruthy()
})

test("an error's header shows its level, environment and status, and Overview its facts and the newest occurrence's message and stack", async () => {
  mount()
  const pane = await article()
  expect(within(pane).getByRole('heading', { name: 'TypeError: token is null' })).toBeTruthy()
  expect(within(pane).getAllByText('Error')).not.toHaveLength(0)
  expect(within(pane).getByText('Active')).toBeTruthy()
  expect(within(pane).getByRole('tab', { name: 'Occurrences (2)' })).toBeTruthy()
  for (const [label, value] of [['Occurrences', '1,234'], ['First seen', '2d ago'], ['Last seen', '2h ago'], ['Framework', 'node'], ['Assigned to', 'No one'], ['Resolved in', 'Not resolved']]) {
    expect(within(pane).getByText(label!).nextElementSibling?.textContent).toBe(value)
  }
  const newest = within(pane).getByRole('region', { name: 'Newest occurrence' })
  expect(within(newest).getByText('TypeError: token is null')).toBeTruthy()
  const trace = within(newest).getByRole('list', { name: 'Stack trace' })
  expect(within(trace).getByText('src/auth/session.ts:84')).toBeTruthy()
  expect(trace.querySelector('[data-library]')?.textContent).toContain('node_modules/express/lib/router.js:280')
  expect(trace.querySelector('.rb-code')?.textContent).toBe('    83  const s = load()\n›   84  return s.token')
})

test('an error with no recent occurrences says so on both tabs', async () => {
  mount({ [DETAIL]: detail({ occurrences: [], newest: null }) })
  const pane = await article()
  expect(within(pane).getByText('Rollbar has no recent occurrences for this error.')).toBeTruthy()
  fireEvent.click(within(pane).getByRole('tab', { name: 'Occurrences' }))
  expect(within(pane).getByText('Rollbar has no recent occurrences for this error.')).toBeTruthy()
})

test('Occurrences lists them beside "Choose an occurrence"; the newest shows from the error and another is read on its own', async () => {
  const { fake } = mount({ [PART]: OLDER })
  const pane = await article()
  fireEvent.click(within(pane).getByRole('tab', { name: 'Occurrences (2)' }))
  expect(within(pane).getByText('Choose an occurrence')).toBeTruthy()
  expect(within(pane).getByText('Its stack trace shows here.')).toBeTruthy()
  const rows = within(within(pane).getByRole('list', { name: 'Occurrences' })).getAllByRole('button')
  expect(rows.map((row) => row.textContent)).toEqual(['2h agoproduction · aabbcc1 · jo', '5h agostaging · aabbcc0 · sam'])

  fireEvent.click(rows[0]!)
  const newest = await within(pane).findByRole('article', { name: 'TypeError: token is null' })
  expect(within(newest).getByText('POST https://app.example.test/api/login')).toBeTruthy()
  expect(within(newest).getByText('api-2')).toBeTruthy()
  expect(fake.calls.some((c) => c.path.includes('/parts/'))).toBe(false)

  fireEvent.click(rows[1]!)
  const older = await within(pane).findByRole('article', { name: 'TypeError: token is undefined' })
  expect(within(older).getByText('GET https://app.example.test/login')).toBeTruthy()
  expect(within(older).getByText('src/auth/session.ts:80')).toBeTruthy()
  expect(rows[1]!.getAttribute('aria-pressed')).toBe('true')
  expect(fake.calls.filter((c) => c.path.includes('/parts/')).map((c) => c.path)).toEqual([PART])
})

test("an occurrence that can't be read says so", async () => {
  mount({ [PART]: new ApiError(502, 'rollbar_unavailable', "Rollbar didn't answer. Try again soon.") })
  const pane = await article()
  fireEvent.click(within(pane).getByRole('tab', { name: 'Occurrences (2)' }))
  fireEvent.click(within(within(pane).getByRole('list', { name: 'Occurrences' })).getAllByRole('button')[1]!)
  expect(await within(pane).findByText("Couldn't load this occurrence.")).toBeTruthy()
  expect(within(pane).getByText("Rollbar didn't answer. Try again soon.")).toBeTruthy()
})

test('Copy error details puts the error, its stack and its request on the clipboard', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  mount()
  const pane = await article()
  const button = within(pane).getByRole('button', { name: 'Copy error details' })
  expect(button.getAttribute('title')).toBe('Copies the error, stack, and request as text for an agent or a ticket.')
  fireEvent.click(button)
  expect(await within(pane).findByText('Copied the error details')).toBeTruthy()
  expect(writeText).toHaveBeenCalledWith([
    'Rollbar #142 [error] TypeError: token is null',
    '',
    'TypeError: token is null',
    '  at node_modules/express/lib/router.js:280 in handle',
    '  at src/auth/session.ts:84 in readSession',
    '',
    'environment: production',
    'version: aabbcc1',
    'request: POST https://app.example.test/api/login',
    'context: auth#login',
    'occurrences: 1234',
    'link: https://rollbar.com/occurrence/uuid/?uuid=aaaa',
  ].join('\n'))
})

const SEED: SourceSeed = {
  name: 'TypeError: token is null',
  branch: 'rollbar-142-typeerror-token-is-null',
  prompt: 'Investigate Rollbar error #142 and find the cause. The newest stack trace is in your context.',
}
const CHOICES = { defaultBranch: 'main', branches: ['main'], freeWorktrees: [], freeBranches: [], projectFolder: { available: false, branch: null } }
const MADE: Worktree = {
  id: 'w-new', projectId: 'p1', name: SEED.name, branch: SEED.branch, path: '/code/rollbar-142', isPrimary: false, archivedAt: null, prNumber: null,
  provisioning: { status: 'running', log: '' }, origin: { kind: 'issue', provider: 'rollbar', identifier: '#142' }, order: 0, createdAt: 0,
}

test('Start a worktree names it after the error on its rollbar branch, with Ask Claude unticked, so no prompt is handed on', async () => {
  const sent: unknown[] = []
  const { started } = mount({
    '/v1/projects/p1/sources/rollbar/items/%23142/seed?connection=r1': SEED,
    '/v1/projects/p1/worktree-choices': CHOICES,
    'POST /v1/projects/p1/sources/rollbar/items/%23142/worktree?connection=r1': (body: unknown) => (sent.push(body), MADE),
  })
  fireEvent.click(within(await article()).getByRole('button', { name: 'Start a worktree' }))
  const dialog = await screen.findByRole('dialog', { name: 'Start a worktree' })
  const field = (label: string) => within(dialog).getByLabelText(label) as HTMLInputElement
  await waitFor(() => expect(field('Name').value).toBe('TypeError: token is null'))
  expect(field('Branch').value).toBe('rollbar-142-typeerror-token-is-null')
  expect(field('Ask Claude to start').checked).toBe(false)
  fireEvent.click(within(dialog).getByRole('button', { name: 'start' }))
  await waitFor(() => expect(started).toHaveBeenCalledWith(MADE, null))
  expect(sent).toEqual([{ name: SEED.name, branch: SEED.branch, base: 'main' }])
})

test('Project settings maps a Rollbar connection whole, by one box named for it, beside Linear teams', async () => {
  const providers: SourceProviderInfo[] = [
    { id: 'linear', label: 'Linear', fields: [], hint: '' },
    { id: 'rollbar', label: 'Rollbar', fields: [], hint: '', wholeConnection: true },
  ]
  const sent: unknown[] = []
  const fake = fakeApi({
    '/v1/sources/providers': providers,
    '/v1/sources/connections': [acme, web],
    '/v1/projects/p1/sources': [],
    '/v1/projects/p1/sources/detection': DEFAULT_ISSUE_DETECTION,
    '/v1/sources/connections/c1/scopes': [{ id: 'team:t-eng', label: 'Engineering (team)' }],
    '/v1/sources/connections/r1/scopes': [{ id: '77', label: 'web' }],
    'PUT /v1/projects/p1/sources': (body: { sources: ProjectSource[] }) => (sent.push(body), body.sources),
  })
  let save: (() => Promise<boolean>) | undefined
  render(() => <SourcesSettings api={fake.api} projectId="p1" register={(s) => (save = s)} />)
  const box = (await screen.findByLabelText('Rollbar · web')) as HTMLInputElement
  expect(box.checked).toBe(false)
  expect(screen.queryByText('web')).toBeNull()
  expect(screen.getByText('Linear · Acme')).toBeTruthy()
  fireEvent.click(box)
  await save!()
  expect(sent).toEqual([{ sources: MAPPED }])
})
