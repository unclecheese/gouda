import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, PullRequest, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { SessionGlance } from '@gouda/plugin-agents/contract/glance.ts'
import type { ListedPull } from '@gouda/plugin-github/contract.ts'
import type { DevServerStatus } from '@gouda/plugin-terminal/contract.ts'
import type { WorkflowRun, WorkflowsSummary } from '@gouda/plugin-workflows/contract.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { taskName } from '../src/state/home.ts'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const HOUR = 3_600_000
const project = (id: string, name: string, extra: Partial<Project> = {}): Project => ({
  id, name, slug: name.toLowerCase(), repoPath: `/code/${name}`, colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0, ...extra,
})
const worktree = (id: string, projectId: string, name: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId, name, branch: name, path: `/code/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: Date.now() - 12 * HOUR, ...extra,
})
const session = (id: string, worktreeId: string, state: Session['state'], extra: Partial<Session> = {}): Session => ({
  id, worktreeId, title: id, harness: 'claude', acpSessionId: null, state, order: 0, createdAt: Date.now(), closedAt: null, ...extra,
})
const glance = (sessionId: string, extra: Partial<SessionGlance> = {}): SessionGlance => ({
  sessionId, activeAt: Date.now(), turnAt: null, endedAt: null, files: 0, tool: null, plan: null, request: null, error: null, ...extra,
})
const pull = (number: number, extra: Partial<ListedPull> = {}): ListedPull => ({
  number, title: `Pull ${number}`, url: `https://github.com/acme/alpha/pull/${number}`, state: 'open', draft: false, author: 'sam', headRef: `branch-${number}`, baseRef: 'main', fork: false,
  updatedAt: Date.now() - HOUR, reviewDecision: null, mergeStateStatus: 'CLEAN', checks: 'SUCCESS', reviewRequests: [], teamReviewRequests: [], stackedOn: null, worktreeId: null, assignees: [], ...extra,
})
const summary: WorkflowsSummary = { runs: [], next: null, upcoming: [], paused: 'none' }

const WORKTREES = [
  worktree('a-main', 'p1', 'main', { isPrimary: true }),
  worktree('ask', 'p1', 'fix-auth'),
  worktree('broke', 'p1', 'recipe-parser'),
  worktree('done', 'p1', 'checkout-redesign'),
  worktree('busy', 'p1', 'search-indexing'),
  worktree('b-main', 'p2', 'main', { isPrimary: true }),
]

function mount(routes: Record<string, unknown> = {}, ui: Record<string, unknown> = { home: true }) {
  localStorage.setItem('gouda.ui', JSON.stringify(ui))
  const fake = fakeApi({
    '/v1/projects': [project('p1', 'Alpha', { githubRepo: 'acme/alpha' }), project('p2', 'Beta')],
    '/v1/worktrees': WORKTREES,
    '/v1/git/status': {},
    '/v1/github/prs': {},
    '/v1/sessions': [],
    '/v1/sessions/glance': [],
    '/v1/workflow-runs?limit=30': [],
    '/v1/workflows/summary': summary,
    '/v1/dev-servers': [],
    '/v1/projects/p1/pulls?state=open&filter=mine': { pulls: [], more: false },
    '/v1/projects/p1/pulls?state=open&filter=review': { pulls: [], more: false },
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const home = () => screen.queryByRole('main', { name: 'Home' })
const region = (name: string) => within(screen.getByRole('region', { name }))
const tags = () => [...document.querySelectorAll('.inbox-item .inbox-tag')].map((tag) => tag.textContent)

test('the Home tile shows Home in place of the sidebar and worktree, and picking a project leaves it', async () => {
  mount({}, {})
  const rail = within(await screen.findByRole('navigation', { name: 'Projects' }))
  expect(home()).toBeNull()

  fireEvent.click(rail.getByRole('button', { name: 'Home' }))

  expect(home()).not.toBeNull()
  expect(rail.getByRole('button', { name: 'Home' }).hasAttribute('data-active')).toBe(true)
  expect(document.querySelector('.titlebar')!.textContent).toContain('home')
  expect(document.querySelector('.footer')!.textContent).toContain('0 running · 0 need input · 0 in inbox⌘0 home · ⌘1–2 projects')

  fireEvent.click(await rail.findByRole('button', { name: 'Beta' }))
  expect(home()).toBeNull()
  expect(rail.getByRole('button', { name: 'Home' }).hasAttribute('data-active')).toBe(false)
})

test('⌘0 goes Home', async () => {
  localStorage.setItem('gouda.ui', JSON.stringify({}))
  const fake = fakeApi({
    '/v1/projects': [project('p1', 'Alpha')], '/v1/worktrees': [WORKTREES[0]!], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    '/v1/sessions/glance': [], '/v1/workflow-runs?limit=30': [], '/v1/workflows/summary': summary, '/v1/dev-servers': [],
    '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })

  fireEvent.keyDown(window, { key: '0', metaKey: true })

  await waitFor(() => expect(home()).not.toBeNull())
})

test('the inbox puts what waits on you first, says what each wants, and filters by kind', async () => {
  const request = { type: 'request' as const, requestId: 'r1', kind: 'permission' as const, title: 'Run rm -rf build', options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' as const }, { id: 'reject', label: 'Reject', kind: 'reject_once' as const }], at: Date.now() - 8 * 60_000 }
  mount({
    '/v1/sessions': [
      session('s1', 'ask', 'needs_input'),
      session('s2', 'broke', 'error', { unread: true, title: 'tests' }),
      session('s3', 'done', 'idle', { unread: true, title: 'copy-review' }),
      session('s4', 'done', 'idle'),
    ],
    '/v1/sessions/glance': [
      glance('s1', { request }),
      glance('s2', { error: 'pnpm test exited 1' }),
      glance('s3', { turnAt: Date.now() - 10 * 60_000, endedAt: Date.now() - 3 * 60_000, files: 3 }),
    ],
    '/v1/projects/p1/pulls?state=open&filter=mine': { pulls: [pull(88, { mergeStateStatus: 'DIRTY', worktreeId: 'busy' }), pull(90)], more: false },
  })

  await waitFor(() => expect(tags()).toEqual(['Needs input', 'Failed', 'Conflict', 'Finished']))
  const inbox = region('Inbox')
  expect(await inbox.findByText('Run rm -rf build')).toBeTruthy()
  expect(inbox.getByText('8m')).toBeTruthy()
  expect(inbox.getByText('Session "tests" failed: pnpm test exited 1')).toBeTruthy()
  expect(inbox.getByText('Conflicts with main · Pull 88')).toBeTruthy()
  expect(inbox.getByText('Session "copy-review" finished a turn · 7m 0s · 3 files changed')).toBeTruthy()
  expect(document.querySelector('.footer')!.textContent).toContain('0 running · 1 need input · 4 in inbox')

  fireEvent.click(inbox.getByRole('button', { name: /^Blocked/ }))
  expect(tags()).toEqual(['Failed', 'Conflict'])
  fireEvent.click(inbox.getByRole('button', { name: /^Reviews/ }))
  expect(inbox.getByText('No reviews waiting.')).toBeTruthy()
})

test('a quick answer answers the question there, and a click goes to the session', async () => {
  const request = { type: 'request' as const, requestId: 'r1', kind: 'question' as const, title: 'Pick one', questions: [{ id: 'q1', prompt: 'IndexedDB or localStorage?', options: [{ id: 'a', label: 'IndexedDB' }, { id: 'b', label: 'localStorage' }] }], at: Date.now() }
  const fake = mount({ '/v1/sessions': [session('s1', 'ask', 'needs_input')], '/v1/sessions/glance': [glance('s1', { request })] })
  const inbox = region('Inbox')

  fireEvent.click(await inbox.findByRole('button', { name: '2localStorage' }))

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/sessions/s1/requests/r1', body: { answers: { q1: 'localStorage' } } }))
  expect(home()).not.toBeNull()

  fireEvent.click(inbox.getByText('IndexedDB or localStorage?'))
  expect(home()).toBeNull()
  expect(JSON.parse(localStorage.getItem('gouda.ui')!)).toMatchObject({ projectId: 'p1', worktreeByProject: { p1: 'ask' }, sessionByWorktree: { ask: 's1' } })
})

test('in flight shows each running session, what it is doing now, and how far through its plan', async () => {
  mount({
    '/v1/sessions': [session('s1', 'busy', 'running')],
    '/v1/sessions/glance': [glance('s1', { turnAt: Date.now() - 5 * 60_000, tool: { id: 't1', title: 'Edit', kind: 'edit', path: '/code/search-indexing/src/index.ts' }, plan: { done: 2, total: 4 } })],
  })
  const card = await region('In flight').findByRole('button', { name: /search-indexing/ })
  await waitFor(() => expect(card.querySelector('.flight-tool')!.textContent).toBe('●editsrc/index.ts'))
  expect(card.querySelector('.flight-clock')!.textContent).toMatch(/^5m \d+s$/)
  expect(card.querySelectorAll('.flight-segs span[data-done]')).toHaveLength(2)
  expect(card.querySelector('.flight-progress .n')!.textContent).toBe('2/4')
  expect(document.querySelector('.footer')!.textContent).toContain('1 running')
})

test('the launchpad starts a worktree named for the task in the project picked, then Claude on it', async () => {
  const made = worktree('new', 'p2', 'fix-the-login-redirect')
  const fake = mount({
    'POST /v1/projects/p2/worktrees': made,
    'POST /v1/worktrees/new/sessions': session('s9', 'new', 'idle'),
  })
  const pad = region('Launchpad')
  fireEvent.click(await pad.findByRole('button', { name: 'Beta' }))
  fireEvent.input(pad.getByLabelText('Task'), { target: { value: 'Fix the login redirect bug' } })
  expect(document.querySelector('.launchpad-branch')!.textContent).toBe('→ beta · fix-the-login-redirect')

  fireEvent.keyDown(pad.getByLabelText('Task'), { key: 'Enter' })

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p2/worktrees', body: { kind: 'new', name: 'fix-the-login-redirect', branch: 'fix-the-login-redirect' } }))
  await waitFor(() => expect(home()).toBeNull())
  fake.routes['/v1/worktrees'] = [...WORKTREES, made]
  fake.emit('worktrees:changed', {})
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/sessions/s9/prompt', body: { text: 'Fix the login redirect bug' } }))
})

test('a task’s name is its first words, stepping past one the project has', () => {
  expect(taskName('Split CartSummary into smaller components', [])).toBe('split-cartsummary-into-smaller')
  expect(taskName('Fix: auth/session timeout', ['fix-auth-session-timeout'])).toBe('fix-auth-session-timeout-2')
  expect(taskName('   ', [])).toBe('task')
})

test('the lists offer what’s assigned to you and reviews asked of you, and start or check one out', async () => {
  const item = { provider: 'linear', connectionId: 'c1', identifier: 'ENG-231', title: 'Promo codes ignore currency', url: 'https://linear.app/x/ENG-231', summary: {} }
  const fake = mount({
    '/v1/sources/connections': [{ id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'me', status: 'ok', createdAt: 0 }],
    '/v1/projects/p1/sources': [{ connectionId: 'c1', scopeId: 't1' }],
    '/v1/projects/p2/sources': [],
    '/v1/projects/p1/sources/linear/mine': { items: [item], failures: [] },
    '/v1/projects/p1/sources/linear/items/ENG-231/seed?connection=c1': { name: 'eng-231-promo', branch: 'eng-231-promo', prompt: 'Fix ENG-231' },
    'POST /v1/projects/p1/sources/linear/items/ENG-231/worktree?connection=c1': worktree('eng', 'p1', 'eng-231-promo'),
    '/v1/projects/p1/pulls?state=open&filter=review': { pulls: [pull(422, { title: 'Tax rounding', author: 'sam' })], more: false },
    'POST /v1/projects/p1/pulls/422/checkout': worktree('rev', 'p1', 'sam/tax-rounding'),
  })
  const assigned = region('Assigned to you')
  expect(await assigned.findByText('Promo codes ignore currency')).toBeTruthy()
  expect(assigned.getByText('Alpha · ENG-231')).toBeTruthy()
  const reviews = region('Review requests')
  expect(await reviews.findByText('Tax rounding')).toBeTruthy()
  expect(reviews.getByText('Alpha · #422 · sam')).toBeTruthy()

  fireEvent.click(reviews.getByRole('button', { name: 'review' }))

  await waitFor(() => expect(home()).toBeNull())
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/pulls/422/checkout', body: undefined })
  expect(JSON.parse(localStorage.getItem('gouda.ui')!)).toMatchObject({ worktreeByProject: { p1: 'rev' }, toolByWorktree: { rev: 'pr' } })

  fireEvent.click(within(screen.getByRole('navigation', { name: 'Projects' })).getByRole('button', { name: 'Home' }))
  fireEvent.click(region('Assigned to you').getByRole('button', { name: 'start' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/sources/linear/items/ENG-231/worktree?connection=c1', body: { name: 'eng-231-promo', branch: 'eng-231-promo' } }))
  await waitFor(() => expect(home()).toBeNull())
})

test('recent worktrees list the ones last worked in first, with their state', async () => {
  mount({
    '/v1/sessions': [session('s1', 'busy', 'running'), session('s2', 'ask', 'needs_input'), session('s3', 'broke', 'idle')],
    '/v1/sessions/glance': [glance('s1', { activeAt: Date.now() - 1000 }), glance('s2', { activeAt: Date.now() - 2000 }), glance('s3', { activeAt: Date.now() + 5000 })],
  })
  const recent = region('Recent worktrees')
  await waitFor(() => expect(recent.getAllByRole('button').map((row) => row.querySelector('.home-row-title')!.textContent).slice(0, 3)).toEqual(['recipe-parser', 'search-indexing', 'fix-auth']))
  expect(recent.getAllByRole('button').slice(0, 3).map((row) => row.querySelector('.home-row-dot')!.getAttribute('data-state'))).toEqual(['idle', 'running', 'input'])
})

test('usage shows every plan window with what’s used and when it resets', async () => {
  const resetsAt = Date.now() + 2 * HOUR + 14 * 60_000 + 30_000
  mount({ '/v1/usage/limits': { available: true, limits: [{ window: 'seven_day_opus', utilization: 71, resetsAt: Date.now() + 3 * 24 * HOUR, status: 'allowed' }, { window: 'five_hour', utilization: 62, resetsAt, status: 'allowed' }] } })
  const usage = region('Usage')
  await waitFor(() => expect([...document.querySelectorAll('.usage-row-head span:first-child')].map((label) => label.textContent)).toEqual(['5-hour window', 'Weekly · Opus']))
  expect(usage.getByText('62%')).toBeTruthy()
  expect(usage.getByText('↻ resets in 2h 14m')).toBeTruthy()
  expect(document.querySelector('.usage-row[data-tone="warn"]')!.textContent).toContain('Weekly · Opus')
})

test('workflows show live and recent runs and the next schedules, and pause every project', async () => {
  const run = (id: string, name: string, status: WorkflowRun['status'], at: number): WorkflowRun => ({
    id, worktreeId: 'busy', workflowId: name, name, status, posture: 'autonomous' as WorkflowRun['posture'], error: null, usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }, createdAt: at, updatedAt: at,
  })
  const fake = mount({
    '/v1/workflow-runs?limit=30': [run('r1', 'nightly-deps', 'running', Date.now() - 60_000), run('r2', 'e2e-smoke', 'failed', Date.now() - 2 * HOUR), { ...run('r3', 'child', 'failed', Date.now()), rootRunId: 'r1' }],
    '/v1/workflows/summary': { ...summary, upcoming: [{ workflow: 'weekly-report', projectId: 'p2', at: Date.now() + 3 * 24 * HOUR }] },
    'POST /v1/workflow-triggers/pause': (body: { paused: boolean }) => ({ ...summary, paused: body.paused ? 'all' : 'none' }),
  })
  const panel = region('Workflows')
  await waitFor(() => expect(panel.getAllByRole('button').filter((b) => b.classList.contains('wf-row')).map((b) => b.querySelector('.wf-text span')!.textContent)).toEqual(['nightly-deps', 'e2e-smoke']))
  expect(panel.getByText('Alpha · 2h ago')).toBeTruthy()
  expect(panel.getByText('failed')).toBeTruthy()
  expect(panel.getByText('weekly-report')).toBeTruthy()
  expect(panel.getByText('Beta · next run')).toBeTruthy()

  fireEvent.click(panel.getByRole('button', { name: '❚❚ pause all' }))

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/workflow-triggers/pause', body: { paused: true } }))
  expect(await panel.findByRole('button', { name: '▶ resume all' })).toBeTruthy()
  expect(panel.queryByText('weekly-report')).toBeNull()
})

test('housekeeping finds merged worktrees still out, changes left uncommitted, and servers left running', async () => {
  const old = Date.now() - 2 * 24 * HOUR
  const merged: PullRequest = { number: 398, title: 'Copy', url: 'u', state: 'merged', headBranch: 'onboarding-copy', updatedAt: 0, author: 'me', mine: true, review: null }
  const server: DevServerStatus = { worktreeId: 'left', state: 'ready', url: 'http://localhost:3000', port: 3000, terminalId: 't', exitCode: null, error: null, tail: null }
  const fake = mount({
    '/v1/worktrees': [...WORKTREES, worktree('copy', 'p1', 'onboarding-copy', { createdAt: old }), worktree('left', 'p1', 'invoice-pdf', { createdAt: old })],
    '/v1/github/prs': { copy: merged },
    '/v1/git/status': { left: { branch: 'invoice-pdf', head: 'abc', dirty: true, modified: 1, untracked: 1, ahead: 0, behind: 0, upstream: null, remote: 'origin', operation: null, conflicted: 0 } },
    '/v1/dev-servers': [server],
  })
  const panel = region('Housekeeping')
  expect(await panel.findByText('1 merged worktree not archived')).toBeTruthy()
  expect(panel.getByText('onboarding-copy')).toBeTruthy()
  expect(panel.getByText('1 idle worktree with uncommitted changes')).toBeTruthy()
  expect(panel.getByText('invoice-pdf · 2 files')).toBeTruthy()
  expect(panel.getByText('1 dev server left running')).toBeTruthy()
  expect(panel.getByText(':3000 · invoice-pdf')).toBeTruthy()

  fireEvent.click(panel.getByRole('button', { name: 'stop idle' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/left/dev-server/stop', body: undefined }))
  fake.emit('dev-server:changed', { ...server, state: 'stopped' })
  await waitFor(() => expect(panel.queryByText('1 dev server left running')).toBeNull())

  fireEvent.click(panel.getByRole('button', { name: 'open' }))
  expect(home()).toBeNull()
  expect(JSON.parse(localStorage.getItem('gouda.ui')!)).toMatchObject({ worktreeByProject: { p1: 'left' }, toolByWorktree: { left: 'changes' } })
})
