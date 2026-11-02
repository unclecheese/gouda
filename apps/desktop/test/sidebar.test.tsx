import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, PullRequest, ReviewStatus, Session, SessionState, Worktree } from '@gouda/protocol/domain.ts'
import type { ListedPull } from '@gouda/plugin-github/contract.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const worktree = (id: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId: 'p1', name: id, branch: id, path: `/code/${id}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0, ...extra,
})
const pull = (number: number, extra: Partial<PullRequest> = {}): PullRequest => ({
  number, title: `Pull ${number}`, url: `https://github.com/acme/widgets/pull/${number}`, state: 'open', headBranch: `branch-${number}`, updatedAt: 0,
  author: 'octocat', mine: true, review: null, ...extra,
})
const theirs = (number: number, review: ReviewStatus, extra: Partial<PullRequest> = {}) => pull(number, { author: 'ana', mine: false, review, ...extra })
const listed = (number: number, extra: Partial<ListedPull> = {}): ListedPull => ({
  number, title: `Pull ${number}`, url: `https://github.com/acme/widgets/pull/${number}`, state: 'open', draft: false, author: 'ana',
  headRef: `branch-${number}`, baseRef: 'main', fork: false, updatedAt: Date.now() - 3_600_000, reviewDecision: null, mergeStateStatus: 'CLEAN',
  checks: null, reviewRequests: [], teamReviewRequests: [], stackedOn: null, worktreeId: null, assignees: [], ...extra,
})

const WORKTREES = [
  worktree('main', { name: 'Main', isPrimary: true, path: '/code/widgets' }),
  worktree('wip'), worktree('mine'), worktree('fresh'), worktree('feedback'), worktree('approved'), worktree('shipped'), worktree('dropped'),
]
const PRS: Record<string, PullRequest> = {
  mine: pull(1),
  fresh: theirs(2, 'reviewing'),
  feedback: theirs(3, 'in_revision'),
  approved: theirs(4, 'approved'),
  shipped: theirs(5, 'approved', { state: 'merged' }),
  dropped: theirs(6, 'reviewing', { state: 'closed' }),
}
const session = (id: string, worktreeId: string, state: SessionState, extra: Partial<Session> = {}): Session => ({
  id, worktreeId, title: id, harness: 'claude', acpSessionId: null, state, order: 0, createdAt: 0, closedAt: null, ...extra,
})
const offGitHub: Project = {
  id: 'p1', name: 'Widgets', slug: 'widgets', repoPath: '/code/widgets', colour: '#ff9357', label: null, iconPath: null, iconBackground: false,
  githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}

/** The sidebar list top to bottom: each group's title as `# Title`, and each row's name. */
const outline = () =>
  [...document.querySelectorAll('.sidebar-list .group-title > span:first-child, .sidebar-list .wt-name')]
    .map((el) => (el.classList.contains('wt-name') ? el.textContent : `# ${el.textContent}`))
const row = (name: string) => [...document.querySelectorAll('.sidebar-list .wt-row')].find((el) => el.querySelector('.wt-name')?.textContent === name) as HTMLElement

test('My Work starts with Main, above the groups, and leaves out someone else’s pull requests', async () => {
  mountShell({ '/v1/worktrees': WORKTREES, '/v1/github/prs': PRS })
  await waitFor(() => expect(outline()).toEqual(['Main', '# In progress', 'wip', '# Awaiting feedback', 'mine']))
})

test('Reviews groups someone else’s pull requests by where your review of each stands, then merged or closed, saying whose each is', async () => {
  mountShell({ '/v1/worktrees': WORKTREES, '/v1/github/prs': PRS })
  fireEvent.click(await screen.findByRole('tab', { name: 'Reviews' }))
  await waitFor(() => expect(outline()).toEqual(['# Reviewing', 'fresh', '# In revision', 'feedback', '# Approved', 'approved', '# Merged', 'shipped', '# Closed', 'dropped']))
  expect(row('fresh').textContent).toContain('#2 · ana')
})

test('a project that isn’t on GitHub has no Reviews: it’s all your own work, Main first', async () => {
  localStorage.setItem('gouda.ui', JSON.stringify({ modeByProject: { p1: 'reviews' } }))
  mountShell({ '/v1/projects': [offGitHub], '/v1/worktrees': WORKTREES, '/v1/github/prs': {} })
  await waitFor(() => expect(outline()).toEqual(['Main', '# In progress', 'wip', 'mine', 'fresh', 'feedback', 'approved', 'shipped', 'dropped']))
  expect(screen.queryByRole('tab', { name: 'Reviews' })).toBeNull()
  expect(screen.getByTitle('New worktree')).toBeTruthy()
})

test('My Work or Reviews is kept per project, and stays after a restart', async () => {
  const gadgets: Project = { ...offGitHub, id: 'p2', name: 'Gadgets', slug: 'gadgets', githubRepo: 'acme/gadgets', order: 1 }
  const routes = {
    '/v1/projects': [{ ...offGitHub, githubRepo: 'acme/widgets' }, gadgets],
    '/v1/worktrees': [...WORKTREES, worktree('g-main', { projectId: 'p2', name: 'Main', isPrimary: true, path: '/code/gadgets' })],
    '/v1/github/prs': PRS,
  }
  const picked = (name: string) => screen.getByRole('tab', { name }).getAttribute('aria-selected') === 'true'
  const go = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Projects' })).getByRole('button', { name }))
  mountShell(routes)
  fireEvent.click(await screen.findByRole('tab', { name: 'Reviews' }))
  await waitFor(() => expect(outline()[0]).toBe('# Reviewing'))

  go('Gadgets')
  await waitFor(() => expect(picked('My Work')).toBe(true))
  go('Widgets')
  await waitFor(() => expect(picked('Reviews')).toBe(true))

  cleanup()
  mountShell(routes)
  await waitFor(() => expect(picked('Reviews')).toBe(true))
  expect(outline()[0]).toBe('# Reviewing')
  go('Gadgets')
  await waitFor(() => expect(picked('My Work')).toBe(true))
})

test('Main has no context menu, since it stays', async () => {
  mountShell({ '/v1/worktrees': WORKTREES, '/v1/github/prs': PRS })
  await waitFor(() => expect(row('Main')).toBeTruthy())
  fireEvent.contextMenu(row('Main'))
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.contextMenu(row('wip'))
  expect(within(screen.getByRole('menu')).getByText('Archive')).toBeTruthy()
})

test('the segment not shown circles while an agent works in one of its worktrees, Main counting as My Work', async () => {
  const fake = mountShell({
    '/v1/worktrees': WORKTREES,
    '/v1/github/prs': PRS,
    '/v1/sessions': [session('s1', 'fresh', 'running'), session('s2', 'wip', 'idle')],
    '/v1/sessions/s3/events': [],
    '/v1/sessions/s3/commands': [],
  })
  const orbits = () => screen.getAllByRole('tab').filter((tab) => tab.querySelector('.g-orbit')).map((tab) => tab.textContent)

  await waitFor(() => expect(orbits()).toEqual(['Reviews']))
  fireEvent.click(screen.getByRole('tab', { name: 'Reviews' }))
  expect(orbits()).toEqual([])

  fake.emit('agents:session', session('s3', 'main', 'running'))
  await waitFor(() => expect(orbits()).toEqual(['My Work']))
  fake.emit('agents:session', session('s3', 'main', 'idle'))
  await waitFor(() => expect(orbits()).toEqual([]))
})

test('the segment not shown has the needs-input dot while an agent behind it waits on you, in place of its unread dot', async () => {
  const fake = mountShell({
    '/v1/worktrees': WORKTREES,
    '/v1/github/prs': PRS,
    '/v1/sessions': [session('s1', 'fresh', 'needs_input'), session('s2', 'feedback', 'idle', { unread: true })],
    '/v1/sessions/s3/events': [],
    '/v1/sessions/s3/commands': [],
    '/v1/sessions/s3/queue': [],
  })
  const waiting = () => screen.getAllByRole('tab').filter((tab) => tab.querySelector('.g-dot[data-state="needs_input"]')).map((tab) => tab.textContent)
  const tab = (name: string) => screen.getByRole('tab', { name })

  await waitFor(() => expect(waiting()).toEqual(['Reviews']))
  expect(tab('Reviews').querySelector('.g-unread')).toBeNull()
  fireEvent.click(tab('Reviews'))
  expect(waiting()).toEqual([])

  fake.emit('agents:session', session('s3', 'main', 'needs_input'))
  await waitFor(() => expect(waiting()).toEqual(['My Work']))
  fake.emit('agents:session', session('s3', 'main', 'idle'))
  await waitFor(() => expect(waiting()).toEqual([]))
})

const transcriptRoutes = (...ids: string[]) =>
  Object.fromEntries(ids.flatMap((id) => [[`/v1/sessions/${id}/events`, []], [`/v1/sessions/${id}/commands`, []], [`/v1/sessions/${id}/queue`, []]]))
const unreadSegments = () => screen.getAllByRole('tab').filter((tab) => tab.querySelector('.g-unread')).map((tab) => tab.textContent)

test('a worktree with a turn you haven’t seen is bold with a dot, and the segment not shown has the dot too', async () => {
  mountShell({
    '/v1/worktrees': WORKTREES,
    '/v1/github/prs': PRS,
    '/v1/sessions': [session('s1', 'wip', 'idle', { unread: true }), session('s2', 'fresh', 'idle', { unread: true }), session('s3', 'feedback', 'running', { unread: true })],
  })
  await waitFor(() => expect(row('wip').hasAttribute('data-unread')).toBe(true))
  expect(row('wip').querySelector('.wt-indicator .g-unread')).toBeTruthy()
  expect(row('mine').hasAttribute('data-unread')).toBe(false)
  expect(unreadSegments()).toEqual(['Reviews'])

  fireEvent.click(screen.getByRole('tab', { name: 'Reviews' }))
  expect(unreadSegments()).toEqual(['My Work'])
  expect(row('fresh').querySelector('.wt-indicator .g-unread')).toBeTruthy()
  expect(row('feedback').querySelector('.wt-indicator .g-unread')).toBeNull()
  expect(row('feedback').querySelector('.wt-indicator .g-dot')!.getAttribute('data-state')).toBe('running')
})

test('the session on screen never shows unread, and is marked seen once the window has focus', async () => {
  const fake = mountShell({
    '/v1/worktrees': WORKTREES,
    '/v1/github/prs': PRS,
    '/v1/sessions': [session('s1', 'main', 'idle'), session('s2', 'main', 'idle', { order: 1 })],
    ...transcriptRoutes('s1', 's2'),
  })
  const seen = () => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/seen')).map((c) => c.path)
  await waitFor(() => expect(screen.getAllByRole('tab', { name: /s[12]/ })).toHaveLength(2))
  window.dispatchEvent(new Event('blur'))

  fake.emit('agents:session', session('s1', 'main', 'idle', { unread: true }))
  fake.emit('agents:session', session('s2', 'main', 'idle', { order: 1, unread: true }))
  await waitFor(() => expect(row('Main').hasAttribute('data-unread')).toBe(true))
  const tab = (selected: boolean) => screen.getAllByRole('tab', { name: /s[12]/ }).find((t) => (t.getAttribute('aria-selected') === 'true') === selected)!
  expect(tab(true).hasAttribute('data-unread')).toBe(false)
  expect(tab(false).hasAttribute('data-unread')).toBe(true)
  expect(seen()).toEqual([])

  const [shown, behind] = [tab(true).textContent, tab(false).textContent]
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(seen()).toEqual([`/v1/sessions/${shown}/seen`]))
  fireEvent.click(tab(false))
  await waitFor(() => expect(seen()).toEqual([`/v1/sessions/${shown}/seen`, `/v1/sessions/${behind}/seen`]))
})

test('archiving shows on the row, dimmed with a spinner, until it’s done; then the row goes, or comes back if it failed', async () => {
  let finish: ((outcome: Error | null) => void) | undefined
  const fake = mountShell({ '/v1/worktrees': WORKTREES, '/v1/github/prs': PRS, '/v1/worktrees/wip/containers': [] })
  fake.routes['POST /v1/worktrees/wip/archive'] = () => new Promise((resolve, reject) => {
    finish = (outcome) => (outcome ? reject(outcome) : resolve(null))
  })
  const archive = async () => {
    finish = undefined
    await waitFor(() => expect(row('wip')).toBeTruthy())
    fireEvent.contextMenu(row('wip'))
    fireEvent.click(within(screen.getByRole('menu')).getByText('Archive'))
    await waitFor(() => expect(row('wip').querySelector('.wt-meta')!.textContent).toBe('archiving…'))
    await waitFor(() => expect(finish).toBeTypeOf('function'))
  }

  await archive()
  expect(row('wip').hasAttribute('data-dim')).toBe(true)
  expect(row('wip').querySelector('.wt-indicator .g-spinner')).toBeTruthy()
  fireEvent.contextMenu(row('wip'))
  expect(within(screen.getByRole('menu')).getByText('Archiving…').closest('button')!.disabled).toBe(true)
  fireEvent.keyDown(window, { key: 'Escape' })

  finish!(new Error('git worktree remove failed'))
  await waitFor(() => expect(row('wip').querySelector('.wt-meta')!.textContent).not.toBe('archiving…'))
  expect(row('wip').hasAttribute('data-dim')).toBe(false)
  expect(await screen.findByText('git worktree remove failed')).toBeTruthy()

  await archive()
  finish!(null)
  await waitFor(() => expect(outline()).not.toContain('wip'))
})

test('an archive that left the folder on disk says where it is and why', async () => {
  const fake = mountShell({ '/v1/worktrees': WORKTREES, '/v1/github/prs': PRS, '/v1/worktrees/wip/containers': [] })
  fake.routes['POST /v1/worktrees/wip/archive'] = () => ({ ...worktree('wip'), archivedAt: 1, folderKept: 'git no longer treats it as a worktree' })
  await waitFor(() => expect(row('wip')).toBeTruthy())
  fireEvent.contextMenu(row('wip'))
  fireEvent.click(within(screen.getByRole('menu')).getByText('Archive'))
  await waitFor(() => expect(outline()).not.toContain('wip'))
  expect(await screen.findByText('Archived wip. Its folder is still at /code/wip: git no longer treats it as a worktree.')).toBeTruthy()
})

test('in Reviews, the pencil checks out someone else’s open pull request that has no worktree yet, and nothing else', async () => {
  const made = worktree('pr-8', { prNumber: 8, origin: { kind: 'pull', number: 8 } })
  const fake = mountShell({
    '/v1/worktrees': WORKTREES,
    '/v1/github/prs': PRS,
    '/v1/projects/p1/pulls?state=open&filter=others': { pulls: [listed(2, { worktreeId: 'fresh' }), listed(8, { title: 'Tidy the widget list', author: 'bo' })], more: false },
  })
  fake.routes['POST /v1/projects/p1/pulls/8/checkout'] = () => {
    fake.routes['/v1/worktrees'] = [...WORKTREES, made]
    fake.emit('worktrees:changed', {})
    return made
  }
  fireEvent.click(await screen.findByRole('tab', { name: 'Reviews' }))
  fireEvent.click(screen.getByTitle('Review a pull request'))
  const dialog = await screen.findByRole('dialog', { name: 'Review a pull request' })

  expect(within(dialog).queryByRole('tab')).toBeNull()
  await waitFor(() => expect([...dialog.querySelectorAll('.pick-name')].map((e) => e.textContent)).toEqual(['#8 Tidy the widget list']))
  expect(dialog.querySelector('.pick-meta')!.textContent).toContain('bo')
  fireEvent.click(dialog.querySelector('.pick-row')!)
  fireEvent.click(within(dialog).getByText('create'))

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/projects/p1/pulls/8/checkout', body: {} }))
  await waitFor(() => expect(document.querySelector('.main-title')?.textContent).toContain('pr-8'))
})
