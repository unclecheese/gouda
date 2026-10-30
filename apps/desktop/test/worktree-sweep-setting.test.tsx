import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

async function openWorktreeSettings(sweepMergedWorktrees: boolean | null, swept: unknown[] = []) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
    '/v1/settings': { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, sweepMergedWorktrees },
    'POST /v1/worktrees/sweep': swept,
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  fireEvent.click(await screen.findByRole('button', { name: 'Worktrees' }))
  return { fake, toggle: (await screen.findByLabelText('Remove merged worktrees Gouda doesn’t track')) as HTMLInputElement }
}

test('removing merged worktrees is on by default and can be switched off', async () => {
  const { fake, toggle } = await openWorktreeSettings(null)
  expect(toggle.checked).toBe(true)
  fireEvent.click(toggle)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { sweepMergedWorktrees: false } }))
})

test('Clean up now sweeps, and says how many worktrees went', async () => {
  const swept = [{ projectId: 'p1', path: '/code/alpha.worktrees/a', branch: 'a' }, { projectId: 'p1', path: '/code/alpha.worktrees/b', branch: 'b' }]
  const { fake } = await openWorktreeSettings(false, swept)
  fireEvent.click(screen.getByRole('button', { name: 'Clean up now' }))
  expect(await screen.findByText('Removed 2 worktrees.')).toBeTruthy()
  expect(fake.calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/v1/worktrees/sweep' }))
})
