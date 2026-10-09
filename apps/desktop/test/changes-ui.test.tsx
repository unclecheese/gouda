import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import type { GitStatus, Project, Worktree } from '@gouda/protocol/domain.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { ApiError } from '@gouda/ui/errors.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'

const clean: GitStatus = { branch: 'feature', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature' }

function setup(files: unknown[], git?: Partial<GitStatus>, routes: Record<string, unknown> = {}) {
  const fake = fakeApi({
    [base]: { files },
    [`${base}/diff?path=a.txt`]: { diff: '@@ -1 +1 @@\n-old\n+new\n' },
    [`POST ${base}/commit`]: { sha: 'abc' },
    [`POST ${base}/push`]: { status: clean },
    ...routes,
  })
  const onCommitted = vi.fn()
  const onPushed = vi.fn()
  render(() => (
    <ChangesView
      api={fake.api}
      worktreeId="w1"
      git={git && { ...clean, ...git }}
      onError={(e) => { throw e }}
      onCommitted={onCommitted}
      onPushed={onPushed}
    />
  ))
  return { ...fake, onCommitted, onPushed }
}

const pushButton = () => screen.getByRole('button', { name: /push/i }) as HTMLButtonElement

test('an empty worktree says there is nothing to commit', async () => {
  setup([])
  expect(await screen.findByText('No changes')).toBeTruthy()
})

test('selecting a file shows its diff, and staging posts its path', async () => {
  const { calls } = setup([{ path: 'a.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 1 }])
  fireEvent.click(await screen.findByText('a.txt'))
  expect(await screen.findByText('+new')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Stage'))
  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: `${base}/stage`, body: { paths: ['a.txt'] } }))
})

test('with nothing staged, ⌘⏎ commits everything', async () => {
  const { calls, onCommitted } = setup([{ path: 'a.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 1 }])
  const box = await screen.findByPlaceholderText('Commit message')
  expect(screen.getByText('commit all')).toBeTruthy()
  fireEvent.input(box, { target: { value: 'Ship it' } })
  fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  await waitFor(() => expect(onCommitted).toHaveBeenCalledWith('abc'))
  expect(calls).toContainEqual({ method: 'POST', path: `${base}/commit`, body: { message: 'Ship it', all: true } })
})

test('a git status event for the worktree reloads the list', async () => {
  const { calls, emit } = setup([])
  await screen.findByText('No changes')
  const before = calls.filter((c) => c.path === base).length
  emit('git:status', { worktreeId: 'other' })
  emit('git:status', { worktreeId: 'w1' })
  await waitFor(() => expect(calls.filter((c) => c.path === base).length).toBe(before + 1))
})

test('a clean tree still shows the branch bar with its counts against the upstream', async () => {
  setup([], { ahead: 2, behind: 1 })
  expect(await screen.findByText('No changes')).toBeTruthy()
  expect(screen.getByText('feature')).toBeTruthy()
  expect(screen.getByText('2 ahead · 1 behind')).toBeTruthy()
  expect(screen.getByTitle('Against origin/feature')).toBeTruthy()
  expect(pushButton().disabled).toBe(false)
})

test('a branch level with its upstream has nothing to push', async () => {
  setup([], {})
  expect(await screen.findByText('Up to date')).toBeTruthy()
  expect(pushButton().disabled).toBe(true)
})

test('a branch with no upstream says so, and Push publishes it', async () => {
  const { calls, onPushed } = setup([], { upstream: null })
  expect(await screen.findByText('Not pushed')).toBeTruthy()
  fireEvent.click(pushButton())
  await waitFor(() => expect(onPushed).toHaveBeenCalled())
  expect(calls).toContainEqual({ method: 'POST', path: `${base}/push`, body: undefined })
})

test('a failed push shows why in the bar', async () => {
  const message = "The remote has commits this branch doesn't. Pull them in, then push again."
  const { onPushed } = setup([], { ahead: 1, behind: 1 }, { [`POST ${base}/push`]: new ApiError(409, 'push_rejected', message) })
  fireEvent.click(await screen.findByRole('button', { name: /push/i }))
  expect((await screen.findByRole('alert')).textContent).toBe(message)
  expect(onPushed).not.toHaveBeenCalled()
})

test('a detached HEAD has no branch to push', async () => {
  setup([], { branch: null, upstream: null })
  expect(await screen.findByText('Detached HEAD')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /push/i })).toBeNull()
})

test("the Changes tool follows the worktree's git status and confirms a push", async () => {
  const project: Project = {
    id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
  }
  const worktree: Worktree = {
    id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
  }
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'changes' }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': { w1: { ...clean, upstream: null } }, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    [base]: { files: [] },
    [`POST ${base}/push`]: { status: clean },
  })
  render(() => <StaticServiceProvider client={fake.api}><AppProvider api={fake.api}><Shell /></AppProvider></StaticServiceProvider>)

  expect(await screen.findByText('Not pushed')).toBeTruthy()
  fireEvent.click(pushButton())
  expect(await screen.findByText('Pushed.')).toBeTruthy()
  fake.emit('git:status', { worktreeId: 'w1', status: clean })
  expect(await screen.findByText('Up to date')).toBeTruthy()
  expect(pushButton().disabled).toBe(true)
})
