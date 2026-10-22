import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, PullRequest, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { ProjectSource, SourceConnection } from '@gouda/plugin-sources/contract.ts'
import type { LinearIssueSummary } from '@gouda/plugin-linear/contract.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import type { ToolId } from '../src/state/ui.ts'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Widgets', slug: 'widgets', repoPath: '/code/widgets', colour: '#ff9357', label: null, iconPath: null, iconBackground: false,
  githubRepo: 'acme/widgets', baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const feature: Worktree = {
  id: 'feature', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/feature', isPrimary: false, archivedAt: null, prNumber: 7, provisioning: null, order: 0, createdAt: 0,
}
const made: Worktree = {
  id: 'w-new', projectId: 'p1', name: 'ENG-9 Tidy footer', branch: 'ada/eng-9', path: '/code/eng-9', isPrimary: false, archivedAt: null, prNumber: null,
  provisioning: { status: 'running', log: '' }, origin: { kind: 'issue', provider: 'linear', identifier: 'ENG-9' }, order: 1, createdAt: 1,
}
const linked: PullRequest = { number: 7, title: 'Add widgets', url: 'https://github.com/acme/widgets/pull/7', state: 'open', headBranch: 'feature', updatedAt: 0, author: 'octocat', mine: true, review: null }
const session: Session = { id: 's-new', worktreeId: 'w-new', title: 'session 1', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }
const MAPPED: ProjectSource[] = [{ connectionId: 'c1', scopeId: 'team:t-eng' }]
const PROMPT = 'Work on Linear issue ENG-9. Its details are in your context; read more with issue_detail.'
const summary: LinearIssueSummary = {
  id: 'uuid-ENG-9', identifier: 'ENG-9', title: 'Tidy footer', url: 'https://linear.app/acme/issue/ENG-9', branchName: 'ada/eng-9', priority: 0, priorityLabel: 'No priority',
  updatedAt: Date.now() - 3_600_000, state: { name: 'In Progress', type: 'started', color: '#f2c94c' }, assignee: null, labels: [],
}
const CHOICES = { defaultBranch: 'main', branches: ['main'], freeWorktrees: [], freeBranches: [], projectFolder: { available: false, branch: null } }

/** The shell on `feature`, linked to acme/widgets#7, with `tool` chosen and the Issues section open. */
function mount(tool: ToolId, routes: Record<string, unknown> = {}) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool, section: 'issues', worktreeByProject: { p1: 'feature' } }))
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [feature],
    '/v1/git/status': {},
    '/v1/github/prs': { feature: linked },
    '/v1/sessions': [],
    '/v1/sources/connections': [acme],
    '/v1/projects/p1/sources': MAPPED,
    '/v1/projects/p1/sources/linear/mine': { items: [], failures: [] },
    '/v1/projects/p1/sources/linear/items': { items: [{ provider: 'linear', connectionId: 'c1', identifier: 'ENG-9', title: summary.title, url: summary.url, summary }], failures: [] },
    '/v1/projects/p1/sources/linear/items/ENG-9/seed?connection=c1': { name: 'ENG-9 Tidy footer', branch: 'ada/eng-9', prompt: PROMPT },
    '/v1/projects/p1/worktree-choices': CHOICES,
    'POST /v1/projects/p1/sources/linear/items/ENG-9/worktree?connection=c1': made,
    'POST /v1/projects/p1/worktrees': made,
    'POST /v1/worktrees/w-new/sessions': session,
    '/v1/sessions/s-new/events': [],
    '/v1/sessions/s-new/commands': [],
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const shownTool = () => document.querySelector('.tool[aria-pressed="true"]')?.getAttribute('title')

/** The new worktree arrives in the list, still being created. */
function arrive(fake: ReturnType<typeof mount>) {
  fake.routes['/v1/worktrees'] = [feature, made]
  fake.emit('worktrees:changed', {})
}

async function createFromDialog(fake: ReturnType<typeof mount>) {
  fireEvent.click(await screen.findByTitle('New worktree'))
  const dialog = await screen.findByRole('dialog', { name: 'New worktree' })
  fireEvent.input(within(dialog).getByLabelText('Name'), { target: { value: 'ENG-9 Tidy footer' } })
  const create = within(dialog).getByRole('button', { name: 'create' }) as HTMLButtonElement
  await waitFor(() => expect(create.disabled).toBe(false))
  fireEvent.click(create)
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New worktree' })).toBeNull())
  arrive(fake)
  await waitFor(() => expect(document.querySelector('.main-title')?.textContent).toBe('ENG-9 Tidy footer'))
}

async function startFromIssue(fake: ReturnType<typeof mount>, askClaude: boolean) {
  const section = await screen.findByRole('list', { name: 'Linear issues' })
  fireEvent.click(await within(section).findByTitle('Start a worktree'))
  const dialog = await screen.findByRole('dialog', { name: 'Start a worktree' })
  await waitFor(() => expect((within(dialog).getByLabelText('Name') as HTMLInputElement).value).toBe('ENG-9 Tidy footer'))
  const ask = within(dialog).getByLabelText('Ask Claude to start') as HTMLInputElement
  if (ask.checked !== askClaude) fireEvent.click(ask)
  fireEvent.click(within(dialog).getByRole('button', { name: 'start' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Start a worktree' })).toBeNull())
  arrive(fake)
  await waitFor(() => expect(document.querySelector('.main-title')?.textContent).toBe('ENG-9 Tidy footer'))
}

/** The new worktree finishes being created. */
function created(fake: ReturnType<typeof mount>) {
  fake.routes['/v1/worktrees'] = [feature, { ...made, provisioning: null }]
  fake.emit('worktrees:changed', {})
}

test('a worktree made in the New worktree dialog opens on the tool that was showing', async () => {
  const fake = mount('changes')
  await createFromDialog(fake)
  expect(shownTool()).toBe('Changes')
})

test('a worktree started from an issue without Ask Claude opens on the tool that was showing', async () => {
  const fake = mount('editor')
  await startFromIssue(fake, false)
  expect(shownTool()).toBe('Editor')
  created(fake)
  await waitFor(() => expect(screen.queryByText('Creating ada/eng-9…')).toBeNull())
  expect(shownTool()).toBe('Editor')
  expect(fake.calls.some((c) => c.path === '/v1/worktrees/w-new/sessions')).toBe(false)
})

test('a worktree started from an issue with Ask Claude opens on the agent once Claude starts', async () => {
  const fake = mount('editor')
  await startFromIssue(fake, true)
  created(fake)
  await waitFor(() => expect(fake.calls.filter((c) => c.path === '/v1/sessions/s-new/prompt')).toHaveLength(1))
  await waitFor(() => expect(shownTool()).toBe('Agent'))
})

test('a tool the new worktree has nothing for gives way to the agent', async () => {
  const fake = mount('pr')
  await createFromDialog(fake)
  expect(shownTool()).toBe('Agent')
})

test('a tool the worktree started from an issue has nothing for gives way to the agent', async () => {
  const fake = mount('pr')
  await startFromIssue(fake, false)
  expect(shownTool()).toBe('Agent')
})

test('a tool hidden for the new worktree gives way to the agent', async () => {
  const fake = mount('docker', { '/v1/docker/summaries': [{ worktreeId: 'feature', running: 1, total: 1 }] })
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'GET', path: '/v1/docker/summaries' }))
  await createFromDialog(fake)
  expect(shownTool()).toBe('Agent')
})
