import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import type { GitStatus, Project, Worktree } from '@gouda/protocol/domain.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { ApiError } from '@gouda/ui/errors.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'

const clean: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0 }

function setup(files: unknown[], git?: Partial<GitStatus>, routes: Record<string, unknown> = {}) {
  const fake = fakeApi({
    ...unchangedBranch(base),
    [base]: { files },
    [`${base}/diff?path=a.txt`]: { diff: '@@ -1 +1 @@\n-old\n+new\n' },
    [`POST ${base}/commit`]: { sha: 'abc' },
    [`POST ${base}/push`]: { status: clean },
    ...routes,
  })
  const onCommitted = vi.fn()
  const onPushed = vi.fn()
  const onPulled = vi.fn()
  const mount = () => {
    render(() => (
      <ChangesView
        api={fake.api}
        worktreeId="w1"
        projectId="p1"
        git={git && { ...clean, ...git }}
        defaultBranch="main"
        onError={(e) => { throw e }}
        onCommitted={onCommitted}
        onPushed={onPushed}
        onPulled={onPulled}
      />
    ))
    showUnstaged()
  }
  mount()
  return { ...fake, onCommitted, onPushed, onPulled, mount }
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const fetches = (calls: Array<{ method: string; path: string }>) => calls.filter((c) => c.method === 'POST' && c.path === `${base}/fetch`).length
const openMenu = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Remote actions' }))
  return screen.getByRole('menu')
}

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
  expect(calls).toContainEqual({ method: 'POST', path: `${base}/commit`, body: { message: 'Ship it', all: true, amend: false } })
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
})

test('the main button is the next step for the status, with the git it runs as its tooltip', async () => {
  const cases: Array<[Partial<GitStatus>, string, string]> = [
    [{ upstream: null }, 'Publish', 'git push --set-upstream origin HEAD:feature'],
    [{ behind: 1 }, 'Pull', 'git fetch origin && git merge --ff-only origin/feature'],
    [{ ahead: 1, behind: 1 }, 'Pull', 'git fetch origin && git merge --ff-only origin/feature'],
    [{ ahead: 2 }, 'Push', 'git push --set-upstream origin HEAD:feature'],
    [{}, 'Fetch', 'git fetch origin'],
  ]
  for (const [git, label, command] of cases) {
    setup([], git)
    await waitFor(() => expect(button(label).disabled).toBe(false))
    expect(button(label).title).toBe(command)
    cleanup()
  }
})

test('the menu offers fetch, pull and push, with what each runs, and can pull', async () => {
  const { calls, onPulled } = setup([], { behind: 1 }, { [`POST ${base}/pull`]: { status: clean } })
  await waitFor(() => expect(button('Pull').disabled).toBe(false))
  const menu = await openMenu()
  const items = [...menu.querySelectorAll('[role=menuitem]')] as HTMLButtonElement[]
  expect(items.filter((item) => ['Fetch', 'Pull', 'Push'].includes(item.textContent!)).map((item) => [item.textContent, item.title, item.disabled])).toEqual([
    ['Fetch', 'git fetch origin', false],
    ['Pull', 'git fetch origin && git merge --ff-only origin/feature', false],
    ['Push', 'origin has every commit on this branch.', true],
  ])
  fireEvent.click(items.find((item) => item.textContent === 'Pull')!)
  await waitFor(() => expect(onPulled).toHaveBeenCalled())
  expect(calls).toContainEqual({ method: 'POST', path: `${base}/pull`, body: undefined })
})

test('a branch with no upstream says so, and Publish pushes it', async () => {
  const { calls, onPushed } = setup([], { upstream: null })
  expect(await screen.findByText('Not pushed')).toBeTruthy()
  await waitFor(() => expect(button('Publish').disabled).toBe(false))
  fireEvent.click(button('Publish'))
  await waitFor(() => expect(onPushed).toHaveBeenCalled())
  expect(calls).toContainEqual({ method: 'POST', path: `${base}/push`, body: undefined })
})

test('a failed push shows why in the bar', async () => {
  const message = "The remote has commits this branch doesn't. Pull them in, then push again."
  const { onPushed } = setup([], { ahead: 1 }, { [`POST ${base}/push`]: new ApiError(409, 'push_rejected', message) })
  await waitFor(() => expect(button('Push').disabled).toBe(false))
  fireEvent.click(button('Push'))
  expect((await screen.findByRole('alert')).textContent).toBe(message)
  expect(onPushed).not.toHaveBeenCalled()
})

test('a pull that can’t fast-forward says to pull with rebase', async () => {
  const message = "This branch and origin's copy of it have both moved on, so it can't fast-forward. Use Pull with rebase."
  const { onPulled } = setup([], { ahead: 1, behind: 1 }, { [`POST ${base}/pull`]: new ApiError(409, 'pull_not_fast_forward', message) })
  await waitFor(() => expect(button('Pull').disabled).toBe(false))
  fireEvent.click(button('Pull'))
  expect((await screen.findByRole('alert')).textContent).toBe(message)
  expect(onPulled).not.toHaveBeenCalled()
})

test('a pull while Claude is working asks first, and pulls anyway once confirmed', async () => {
  const busy = new ApiError(409, 'worktree_busy', 'Claude is working in this worktree.')
  const { calls, onPulled } = setup([], { behind: 1 }, {
    [`POST ${base}/pull`]: (body?: { force?: boolean }) => {
      if (!body?.force) throw busy
      return { status: clean }
    },
  })
  await waitFor(() => expect(button('Pull').disabled).toBe(false))
  fireEvent.click(button('Pull'))

  const prompt = await screen.findByRole('alertdialog')
  expect(prompt.textContent).toContain('Claude is working in this worktree. Pull anyway?')
  expect(onPulled).not.toHaveBeenCalled()
  fireEvent.click(button('Pull anyway'))

  await waitFor(() => expect(onPulled).toHaveBeenCalled())
  expect(calls.filter((c) => c.path === `${base}/pull`).map((c) => c.body)).toEqual([undefined, { force: true }])
  expect(screen.queryByRole('alertdialog')).toBeNull()
})

test('cancelling the busy prompt leaves the worktree alone', async () => {
  const { calls } = setup([], { behind: 1 }, { [`POST ${base}/pull`]: new ApiError(409, 'worktree_busy', 'A workflow run is working in this worktree.') })
  await waitFor(() => expect(button('Pull').disabled).toBe(false))
  fireEvent.click(button('Pull'))
  await screen.findByRole('alertdialog')
  fireEvent.click(button('Cancel'))
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(calls.filter((c) => c.path === `${base}/pull`)).toHaveLength(1)
})

test('opening Changes fetches, but not again within a minute', async () => {
  const { calls, mount } = setup([], {})
  await waitFor(() => expect(fetches(calls)).toBe(1))
  await waitFor(() => expect(button('Fetch').disabled).toBe(false))
  cleanup()
  mount()
  await screen.findByText('No changes')
  expect(fetches(calls)).toBe(1)
})

test('Changes fetches again every five minutes while it shows', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const { calls } = setup([], {})
    await waitFor(() => expect(fetches(calls)).toBe(1))
    await waitFor(() => expect(button('Fetch').disabled).toBe(false))
    vi.advanceTimersByTime(5 * 60_000)
    await waitFor(() => expect(fetches(calls)).toBe(2))
  } finally {
    vi.useRealTimers()
  }
})

test('a background fetch that fails is quiet, and a manual one says why', async () => {
  const failure = new ApiError(409, 'auth', "Git couldn't sign in to the remote. Check your git credentials, then try again.")
  setup([], {}, { [`POST ${base}/fetch`]: failure })
  const muted = await screen.findByText("Couldn't fetch")
  expect(muted.title).toBe(failure.message)
  expect(screen.queryByRole('alert')).toBeNull()

  await waitFor(() => expect(button('Fetch').disabled).toBe(false))
  fireEvent.click(button('Fetch'))
  expect((await screen.findByRole('alert')).textContent).toBe(failure.message)
})

test('a repository with no remote fetches quietly without a note', async () => {
  const { calls } = setup([], {}, { [`POST ${base}/fetch`]: new ApiError(409, 'no_remote', 'This repository has no remote.') })
  await waitFor(() => expect(fetches(calls)).toBe(1))
  await waitFor(() => expect(button('Fetch').disabled).toBe(false))
  expect(screen.queryByText("Couldn't fetch")).toBeNull()
})

test('a detached HEAD has no branch to push', async () => {
  setup([], { branch: null, upstream: null })
  expect(await screen.findByText('Detached HEAD')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /push|publish/i })).toBeNull()
})

test("the Changes tool follows the worktree's git status and confirms a push", async () => {
  const project: Project = {
    id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
  }
  const worktree: Worktree = {
    id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
  }
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'changes' }))
  const fake = fakeApi({
    ...unchangedBranch(base),
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': { w1: { ...clean, upstream: null } }, '/v1/github/prs': {},
    '/v1/sessions': [],
    [base]: { files: [] },
    [`POST ${base}/push`]: { status: clean },
  })
  render(() => <StaticServiceProvider client={fake.api}><AppProvider api={fake.api}><Shell /></AppProvider></StaticServiceProvider>)

  expect(await screen.findByText('Not pushed')).toBeTruthy()
  await waitFor(() => expect(button('Publish').disabled).toBe(false))
  fireEvent.click(button('Publish'))
  expect(await screen.findByText('Pushed.')).toBeTruthy()
  fake.emit('git:status', { worktreeId: 'w1', status: clean })
  expect(await screen.findByText('Up to date')).toBeTruthy()
  expect(button('Fetch').disabled).toBe(false)
})
