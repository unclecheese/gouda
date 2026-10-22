import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const session: Session = { id: 's1', worktreeId: 'w1', title: 'one', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }

test("the composer offers the session's commands, and picks up ones Claude announces later", async () => {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [session], '/v1/sessions/s1/events': [],
    '/v1/sessions/s1/commands': [{ name: 'review', description: 'Review the branch' }],
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  const input = (await screen.findByLabelText('Prompt')) as HTMLTextAreaElement
  fireEvent.input(input, { target: { value: '/' } })
  await waitFor(() => expect(screen.getByText('/review')).toBeTruthy())
  fake.emit('agents:commands', { sessionId: 's1', commands: [{ name: 'tdd', description: 'Test first' }] })
  await waitFor(() => expect(screen.getByText('/tdd')).toBeTruthy())
  expect(screen.queryByText('/review')).toBeNull()
})
