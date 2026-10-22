import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { ArchiveView } from '../src/views/ArchiveView.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const old: Worktree = {
  id: 'w2', projectId: 'p1', name: 'old', branch: 'old', path: '/code/alpha.worktrees/old', isPrimary: false, archivedAt: Date.now() - 60_000, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

test('deleting an archived worktree asks twice on the button itself', async () => {
  const fake = fakeApi({ '/v1/projects': [project], '/v1/worktrees': [old], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [] })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><ArchiveView /></AppProvider>
    </StaticServiceProvider>
  ))
  fireEvent.click(await screen.findByText('delete'))
  expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByText('Delete worktree?'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/worktrees/w2' }))
})
