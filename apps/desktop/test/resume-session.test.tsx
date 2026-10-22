import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Session, Worktree } from '@gouda/protocol/domain.ts'
import type { ExternalSession } from '@gouda/plugin-agents/contract/external.ts'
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
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'feature/checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const resumed: Session = {
  id: 's9', worktreeId: 'w1', title: 'Header fix', harness: 'claude', acpSessionId: 'ext-new', state: 'idle', order: 0, createdAt: 0, closedAt: null,
}

function mount(claudeSessions: ExternalSession[]) {
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree],
    '/v1/git/status': {},
    '/v1/github/prs': {},
    '/v1/sessions': [],
    '/v1/sessions/s9/events': [],
    '/v1/worktrees/w1/claude-sessions': claudeSessions,
    'POST /v1/worktrees/w1/sessions': resumed,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const openResume = async () => {
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.click(document.querySelector('.main-title')!)
  fireEvent.click(screen.getByText('Resume session…'))
}

test('the worktree menu resumes a Claude Code session into a new tab', async () => {
  const fake = mount([
    { id: 'ext-new', title: 'Header fix', updatedAt: Date.now() - 5 * 60_000, gitBranch: 'feature/header' },
    { id: 'ext-old', title: 'Older work', updatedAt: Date.now() - 3 * 86_400_000, gitBranch: 'main' },
  ])
  await openResume()
  const dialog = await screen.findByRole('dialog', { name: 'Resume session' })
  expect([...dialog.querySelectorAll('.resume-title')].map((e) => e.textContent)).toEqual(['Header fix', 'Older work'])
  expect(dialog.querySelector('.resume-meta')!.textContent).toBe('5m · feature/header')

  fireEvent.click(screen.getByText('Header fix'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/sessions', body: { resume: 'ext-new' } }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByRole('tab', { name: /Header fix/ }).getAttribute('aria-selected')).toBe('true')
})

test('each Claude Code session says what it cost while Gouda ran it', async () => {
  mount([
    { id: 'ext-new', title: 'Header fix', updatedAt: Date.now() - 5 * 60_000, gitBranch: 'feature/header', costUsd: 1.24 },
    { id: 'ext-old', title: 'Older work', updatedAt: Date.now() - 3 * 86_400_000 },
  ])
  await openResume()
  const dialog = await screen.findByRole('dialog', { name: 'Resume session' })
  expect([...dialog.querySelectorAll('.resume-meta')].map((e) => e.textContent)).toEqual(['5m · feature/header · $1.24', '3d'])
})

test('a worktree with no Claude Code sessions says so', async () => {
  mount([])
  await openResume()
  expect(await screen.findByText(/No Claude Code sessions in/)).toBeTruthy()
})
