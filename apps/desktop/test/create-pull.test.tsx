import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { GitStatus, PullRequest } from '@gouda/protocol/domain.ts'
import type { PullCandidate } from '@gouda/plugin-github/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { mountShell, project, worktree } from './editor-support.tsx'
import { pullDetail } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const NEW = '/v1/worktrees/w1/pull-request/new'
const status: GitStatus = { branch: 'feature/widget-list', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: null, remote: 'origin', operation: null, conflicted: 0 }
const commit = (subject: string, body = '') => ({ sha: subject, subject, body })
const candidate = (extra: Partial<PullCandidate> = {}): PullCandidate =>
  ({ head: 'feature/widget-list', base: 'main', needsPush: true, commits: [commit('Add the widget list', 'It was missing.')], ...extra })
const created: PullRequest = { number: 7, title: 'Add the widget list', url: 'https://github.com/acme/widgets/pull/7', state: 'open', headBranch: 'feature/widget-list', updatedAt: 0, author: 'octocat', mine: true, review: null }

/** The shell on a project on acme/widgets, showing `tool`, its worktree's branch with commits main doesn't have. */
function mount(routes: Record<string, unknown> = {}, tool: 'changes' | 'pr' = 'changes', options: { app?: boolean } = {}) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool }))
  return mountShell({
    '/v1/projects': [{ ...project, githubRepo: 'acme/widgets' }],
    '/v1/worktrees': [{ ...worktree, branch: 'feature/widget-list' }],
    '/v1/git/status': { w1: status },
    '/v1/worktrees/w1/changes': { files: [] },
    [NEW]: candidate(),
    [`${NEW}?base=main`]: candidate(),
    '/v1/github/repos/acme/widgets/branches': ['develop', 'feature/widget-list', 'main'],
    'POST /v1/worktrees/w1/pull-request': created,
    '/v1/github/repos/acme/widgets/pulls/7': pullDetail(),
    '/v1/github/repos/acme/widgets/pulls/7/files': { files: [], completeness: 'complete' },
    ...routes,
  }, options)
}

const createButton = () => screen.findByRole('button', { name: 'Create pull request…' })
const dialog = () => screen.findByRole('dialog', { name: 'Create pull request' })
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement
const shownTool = () => document.querySelector('.tool[aria-pressed="true"]')?.getAttribute('title')

test("Changes offers to create a pull request, prefilled from the branch's one commit, and pushes and creates it", async () => {
  const fake = mount()
  fireEvent.click(await createButton())
  const form = within(await dialog())

  await waitFor(() => expect(field('Title').value).toBe('Add the widget list'))
  expect(field('Description').value).toBe('It was missing.')
  expect(field('From').value).toBe('feature/widget-list')
  expect(field('Into').value).toBe('main')
  await waitFor(() => expect([...(field('Into') as unknown as HTMLSelectElement).options].map((o) => o.value)).toEqual(['develop', 'main']))
  fireEvent.click(form.getByRole('checkbox', { name: 'Create as draft' }))
  fireEvent.click(form.getByRole('button', { name: 'Push and create' }))

  await waitFor(() => expect(fake.calls).toContainEqual({
    method: 'POST', path: '/v1/worktrees/w1/pull-request', body: { title: 'Add the widget list', body: 'It was missing.', base: 'main', draft: true },
  }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Create pull request' })).toBeNull())
  await waitFor(() => expect(shownTool()).toBe('Pull request'))
})

test('several commits title the pull request by the branch and list their subjects, and another base reads its own commits', async () => {
  const fake = mount({
    [`${NEW}?base=main`]: candidate({ needsPush: false, commits: [commit('Add a'), commit('Add b')] }),
    [`${NEW}?base=develop`]: candidate({ base: 'develop', needsPush: false, commits: [commit('Add b')] }),
  })
  fireEvent.click(await createButton())
  const form = within(await dialog())

  await waitFor(() => expect(field('Title').value).toBe('Widget list'))
  expect(field('Description').value).toBe('- Add a\n- Add b')
  expect(form.getByRole('button', { name: 'Create' })).toBeTruthy()

  await waitFor(() => expect(form.getByRole('option', { name: 'develop' })).toBeTruthy())
  fireEvent.change(field('Into'), { target: { value: 'develop' } })
  await waitFor(() => expect(field('Title').value).toBe('Add b'))
  fireEvent.input(field('Title'), { target: { value: 'My own title' } })
  fireEvent.change(field('Into'), { target: { value: 'main' } })
  await waitFor(() => expect(fake.calls.filter((c) => c.path === `${NEW}?base=main`).length).toBe(2))
  expect(field('Title').value).toBe('My own title')
})

test("GitHub's reason for turning the pull request down shows in the form, which stays open", async () => {
  const message = 'A pull request already exists for acme:feature/widget-list.'
  mount({ 'POST /v1/worktrees/w1/pull-request': new ApiError(422, 'pull_rejected', message) })
  fireEvent.click(await createButton())
  const form = within(await dialog())
  await waitFor(() => expect(field('Title').value).toBe('Add the widget list'))

  fireEvent.click(form.getByRole('button', { name: 'Push and create' }))

  expect((await form.findByRole('alert')).textContent).toContain(message)
  expect(screen.getByRole('dialog', { name: 'Create pull request' })).toBeTruthy()
})

test('a push that fails while creating shows why in the form', async () => {
  const message = "The remote has commits this branch doesn't. Pull them in, then push again."
  mount({ 'POST /v1/worktrees/w1/pull-request': new ApiError(409, 'push_rejected', message) })
  fireEvent.click(await createButton())
  const form = within(await dialog())
  await waitFor(() => expect(field('Title').value).toBe('Add the widget list'))
  fireEvent.click(form.getByRole('button', { name: 'Push and create' }))
  expect((await form.findByRole('alert')).textContent).toContain(message)
})

test('Changes offers no pull request for a branch with nothing main lacks, or one already linked', async () => {
  const empty = mount({ [NEW]: candidate({ commits: [] }) })
  await screen.findByText('Not pushed')
  await waitFor(() => expect(empty.calls).toContainEqual({ method: 'GET', path: NEW }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(screen.queryByRole('button', { name: 'Create pull request…' })).toBeNull()
  cleanup()

  mount({ '/v1/github/prs': { w1: created } })
  await screen.findByText('Not pushed')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(screen.queryByRole('button', { name: 'Create pull request…' })).toBeNull()
})

test('the Pull request tool offers to create one when none is linked', async () => {
  mount({}, 'pr')
  expect(await screen.findByText('No pull request for this branch')).toBeTruthy()
  fireEvent.click(await createButton())
  expect(await dialog()).toBeTruthy()
})

test('the palette offers Create pull request… when the worktree could open one', async () => {
  mount({}, 'pr', { app: true })
  await createButton()
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  const input = await screen.findByRole('combobox', { name: 'Command' })
  fireEvent.input(input, { target: { value: 'create pull request' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(await dialog()).toBeTruthy()
})
