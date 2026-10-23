import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import type { ProjectStacks, StackCandidate, StackDone } from '@gouda/plugin-github/contract.ts'
import { mountShell, pullDetail } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const worktree = (id: string, branch: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId: 'p1', name: id, branch, path: `/code/${id}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0, ...extra,
})
const pull = (number: number, headBranch: string): PullRequest => ({
  number, title: `Pull ${number}`, url: `https://github.com/acme/widgets/pull/${number}`, state: 'open', headBranch, updatedAt: 0, author: 'octocat', mine: true, review: null,
})
const STACKS: ProjectStacks = {
  p1: [{
    id: 's1',
    trunk: 'main',
    members: [
      { branch: 'stack/one', pr: 5, merged: true },
      { branch: 'stack/two', pr: 6, merged: false },
      { branch: 'stack/three', pr: 8, merged: false },
      { branch: 'feature', pr: 7, merged: false },
    ],
  }],
}
const ROUTES = {
  '/v1/worktrees': [worktree('feature', 'feature', { prNumber: 7 }), worktree('lower', 'stack/two', { prNumber: 6 }), worktree('lonely', 'lonely')],
  '/v1/github/prs': { feature: pull(7, 'feature'), lower: pull(6, 'stack/two') },
  '/v1/github/stacks': STACKS,
}
const PULL_8 = '/v1/github/repos/acme/widgets/pulls/8'

const names = () => [...document.querySelectorAll('.sidebar-list .wt-row .wt-name')].map((el) => el.textContent)
const members = () => [...document.querySelectorAll('.wt-stack-member')].map((el) => el.textContent)
const row = (name: string) => [...document.querySelectorAll('.sidebar-list .wt-row')].find((el) => el.querySelector('.wt-name')?.textContent === name) as HTMLElement
const member = (branch: string) => document.querySelector(`.wt-stack-member[title="${branch}"]`) as HTMLElement
const ui = () => JSON.parse(localStorage.getItem('gouda.ui')!)

test('a stack’s worktrees show as one row, for the one highest up it, listing its open members bottom first once opened', async () => {
  mountShell(ROUTES)
  await waitFor(() => expect(names()).toEqual(['lonely', 'feature']))
  const toggle = screen.getByRole('button', { name: 'Stack of 3' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(members()).toEqual([])

  fireEvent.click(toggle)
  expect(members()).toEqual(['#6stack/two', '#8stack/three', '#7feature'])

  fireEvent.click(member('stack/two'))
  await waitFor(() => expect(ui().worktreeByProject.p1).toBe('lower'))

  fireEvent.click(member('stack/three'))
  await waitFor(() => expect(ui()).toMatchObject({ worktreeByProject: { p1: 'feature' }, tool: 'pr', stackPullByWorktree: { feature: 8 } }))
  expect(member('stack/three').hasAttribute('data-selected')).toBe(true)
})

test('the PR tool on a stack’s worktree shows any open member in its place, from tabs above it', async () => {
  mountShell({
    ...ROUTES,
    [PULL_8]: pullDetail({ pull: { number: 8, title: 'Middle layer', headRef: 'stack/three', baseRef: 'stack/two' } }),
    [`${PULL_8}/files`]: { files: [], completeness: { kind: 'complete' } },
    [`${PULL_8}/pending-comments`]: [],
  }, { tool: 'pr' })
  const tabs = await screen.findByRole('tablist', { name: 'Pull requests in this stack' })
  expect(within(tabs).getAllByRole('tab').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([['#6', 'false'], ['#8', 'false'], ['#7', 'true']])
  await waitFor(() => expect(document.querySelector('.pr-title')?.textContent).toContain('Add widgets'))

  fireEvent.click(within(tabs).getByRole('tab', { name: '#8' }))
  await waitFor(() => expect(document.querySelector('.pr-title')?.textContent).toContain('Middle layer'))
  expect(within(tabs).getByRole('tab', { name: '#8' }).getAttribute('aria-selected')).toBe('true')
})

test('without stacks, each worktree has its own row and the PR tool has no tabs', async () => {
  mountShell({ ...ROUTES, '/v1/github/stacks': {} }, { tool: 'pr' })
  await waitFor(() => expect(document.querySelector('.pr-title')).not.toBeNull())
  expect(screen.queryByRole('tablist', { name: 'Pull requests in this stack' })).toBeNull()
  expect(names()).toEqual(['lonely', 'feature', 'lower'])
})

test('a pull request stacked by hand on others is offered as a stack, and the offer goes once it is one', async () => {
  const chain: StackCandidate = { trunk: 'main', members: [{ branch: 'stack/two', pr: 6, title: 'Two' }, { branch: 'stack/three', pr: 8, title: 'Three' }, { branch: 'feature', pr: 7, title: 'Feature' }] }
  const done: StackDone = { message: 'Added 3 branches as a stack into main.', warning: null }
  const { calls, emit } = mountShell({
    ...ROUTES,
    '/v1/github/stacks': {},
    '/v1/worktrees/feature/stack/candidate': chain,
    'POST /v1/worktrees/feature/stack/adopt': done,
  }, { tool: 'pr' })
  await waitFor(() => expect(document.querySelector('.pr-stack-offer')).not.toBeNull())
  const offer = document.querySelector('.pr-stack-offer') as HTMLElement
  expect(offer.textContent).toContain('#7 builds on 2 more open pull requests, down to main.')

  fireEvent.click(within(offer).getByRole('button', { name: 'Add as stack' }))
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/v1/worktrees/feature/stack/adopt' })))
  expect(await screen.findByText(done.message)).toBeTruthy()

  emit('github:stacks', STACKS)
  await screen.findByRole('tablist', { name: 'Pull requests in this stack' })
  expect(document.querySelector('.pr-stack-offer')).toBeNull()
})

test('a pull request that builds on no other has no offer', async () => {
  mountShell({ ...ROUTES, '/v1/github/stacks': {}, '/v1/worktrees/feature/stack/candidate': null }, { tool: 'pr' })
  await waitFor(() => expect(document.querySelector('.pr-title')).not.toBeNull())
  expect(document.querySelector('.pr-stack-offer')).toBeNull()
})

test('Delegate… is on the menu of the row standing for a stack, and not on its tucked worktrees’ or others’', async () => {
  mountShell(ROUTES)
  await waitFor(() => expect(names()).toEqual(['lonely', 'feature']))
  const menu = () => screen.getAllByRole('menuitem').map((item) => item.textContent)

  fireEvent.contextMenu(row('feature'))
  expect(menu()).toEqual(['Delegate…', 'Branch', 'Archive'])
  fireEvent.contextMenu(row('lonely'))
  expect(menu()).toEqual(['Branch', 'Archive'])
  fireEvent.click(screen.getByRole('button', { name: 'Stack of 3' }))
  fireEvent.contextMenu(member('stack/two'))
  expect(menu()).toEqual(['Branch', 'Archive'])
})

test('Delegate… on a stack starts Claude in its top worktree on the task, told to put each part on its branch', async () => {
  const session = { id: 's9', worktreeId: 'feature', title: 'Delegated', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }
  const fake = mountShell({ ...ROUTES, 'POST /v1/worktrees/feature/sessions': session, '/v1/sessions/s9/events': [], 'POST /v1/sessions/s9/prompt': {} })
  await waitFor(() => expect(names()).toEqual(['lonely', 'feature']))
  fireEvent.contextMenu(row('feature'))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delegate…' }))

  const dialog = within(await screen.findByRole('dialog', { name: 'Delegate to Claude' }))
  const start = dialog.getByRole('button', { name: 'Start' }) as HTMLButtonElement
  expect(start.disabled).toBe(true)
  fireEvent.input(dialog.getByLabelText('Task'), { target: { value: 'Rename the seed helper, and check it end to end.' } })
  fireEvent.click(start)

  await waitFor(() => expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/v1/sessions/s9/prompt' })))
  const { text } = fake.calls.find((c) => c.path === '/v1/sessions/s9/prompt')!.body as { text: string }
  expect(text).toMatch(/^Rename the seed helper, and check it end to end\.\n\nThis worktree is on a gh stack\. Read stack_overview first/)
  expect(text).toContain('commit each part to its branch with stack_commit')
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delegate to Claude' })).toBeNull())
  expect(ui()).toMatchObject({ worktreeByProject: { p1: 'feature' }, tool: 'agent', sessionByWorktree: { feature: 's9' } })
})
