import { cleanup, fireEvent, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import type { ProjectStacks, StackDone } from '@gouda/plugin-github/contract.ts'
import { useApp, type App } from '../src/state/app.tsx'
import { mountShell, project, worktree } from './editor-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const status: GitStatus = { branch: 'stack/three', head: 'c0ffee1', dirty: true, modified: 1, untracked: 0, ahead: 0, behind: 0, upstream: null, remote: 'origin', operation: null, conflicted: 0 }
const STACKS: ProjectStacks = {
  p1: [{
    id: 's1',
    trunk: 'main',
    members: [
      { branch: 'stack/zero', pr: 4, merged: true },
      { branch: 'stack/one', pr: 5, merged: false },
      { branch: 'stack/two', pr: null, merged: false },
      { branch: 'stack/three', pr: 7, merged: false },
    ],
  }],
}
const done = (message: string, warning: string | null = null): StackDone => ({ message, warning })

/** The Changes tool on `w1`, checked out on `branch`, with one file changed and nothing staged. */
function mount(branch = 'stack/three', routes: Record<string, unknown> = {}) {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'changes' }))
  let app!: App
  const fake = mountShell({
    '/v1/projects': [{ ...project, githubRepo: 'acme/widgets' }],
    '/v1/worktrees': [{ ...worktree, branch }],
    '/v1/git/status': { w1: { ...status, branch } },
    '/v1/github/stacks': STACKS,
    '/v1/worktrees/w1/changes': { files: [{ path: 'a.txt', staged: null, unstaged: 'modified', additions: 1, deletions: 1 }] },
    '/v1/worktrees/w1/changes/branch': { base: 'main', mergeBase: 'b0', files: [] },
    'POST /v1/worktrees/w1/stack/commit': done('Committed to stack/one, and restacked the branches above it.'),
    'POST /v1/worktrees/w1/stack/push': done('Pushed the stack.'),
    'POST /v1/worktrees/w1/stack/sync': done('Synced the stack.', 'Your other changes came back conflicted, and are still stashed.'),
    ...routes,
  }, { inside: () => ((app = useApp()), null) })
  return { ...fake, app: () => app }
}

const picker = () => screen.findByRole('combobox', { name: 'Commit to' }) as Promise<HTMLSelectElement>
const posts = (calls: Array<{ method: string; path: string; body?: unknown }>, path: string) => calls.filter((c) => c.method === 'POST' && c.path === path).map((c) => c.body)

test('on a stack, a commit can go to a branch below, which commits there rather than here and can’t amend', async () => {
  const { calls, app } = mount()
  const select = await picker()
  expect([...select.options].map((o) => o.textContent)).toEqual(['#7 stack/three', 'stack/two', '#5 stack/one'])
  expect(select.value).toBe('')
  expect(screen.getByRole('button', { name: 'commit all' })).toBeTruthy()

  fireEvent.change(select, { target: { value: 'stack/one' } })
  fireEvent.input(screen.getByPlaceholderText('Commit message'), { target: { value: 'Fix the seed' } })

  expect((screen.getByLabelText('Amend') as HTMLInputElement).disabled).toBe(true)
  expect(document.querySelector('.changes-hint')?.textContent).toContain('stages everything, then restacks the branches above')
  fireEvent.click(screen.getByRole('button', { name: 'commit all to #5' }))

  await waitFor(() => expect(posts(calls, '/v1/worktrees/w1/stack/commit')).toEqual([{ member: 'stack/one', message: 'Fix the seed', all: true }]))
  expect(posts(calls, '/v1/worktrees/w1/changes/commit')).toEqual([])
  await waitFor(() => expect(app().toasts().map((t) => t.message)).toContain('Committed to stack/one, and restacked the branches above it.'))
})

test('the bottom of a stack, or a branch on none, commits only to itself', async () => {
  mount('stack/one')
  await screen.findByRole('button', { name: 'Push stack' })
  expect(screen.queryByRole('combobox', { name: 'Commit to' })).toBeNull()
  cleanup()

  mount('loose')
  await screen.findByRole('button', { name: 'commit all' })
  expect(screen.queryByRole('combobox', { name: 'Commit to' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Push stack' })).toBeNull()
})

test('Push stack and Sync stack run on the worktree’s stack and say how it went', async () => {
  const { calls, app } = mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Push stack' }))
  await waitFor(() => expect(posts(calls, '/v1/worktrees/w1/stack/push')).toHaveLength(1))
  await waitFor(() => expect(app().toasts()).toContainEqual(expect.objectContaining({ kind: 'info', message: 'Pushed the stack.' })))

  fireEvent.click(screen.getByRole('button', { name: 'Sync stack' }))
  await waitFor(() => expect(app().toasts()).toContainEqual(expect.objectContaining({
    kind: 'error', message: 'Synced the stack. Your other changes came back conflicted, and are still stashed.',
  })))
})

test('a stack synced because a member merged says so', async () => {
  const { emit, app } = mount()
  await picker()
  emit('github:stack-synced', { projectId: 'p1', worktreeId: 'w1', pr: 5, ok: false, message: '#5 merged, but syncing its stack failed: it conflicts.' })
  await waitFor(() => expect(app().toasts()).toContainEqual(expect.objectContaining({ kind: 'error', message: '#5 merged, but syncing its stack failed: it conflicts.' })))
})
