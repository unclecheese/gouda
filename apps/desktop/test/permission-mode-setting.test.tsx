import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Settings, Worktree } from '@gouda/protocol/domain.ts'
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
const SETTINGS: Settings = { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, sweepMergedWorktrees: null, needsInputSound: null, dockerConfirmDestructive: null, dockerShowStopped: null, keepAwake: null, browserPath: null, claudePermissionMode: null, notifyNeedsInput: null, notifyFinished: null, notifyError: null, dockBadge: null, globalContext: null }

async function openSettings(claudePermissionMode: string | null) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
    '/v1/settings': { ...SETTINGS, claudePermissionMode },
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Settings pages' })).getByRole('button', { name: 'Claude' }))
  return { fake, select: (await screen.findByLabelText(/^Permission mode for new sessions/)) as HTMLSelectElement }
}

test('new sessions start in Claude’s own default until another mode is chosen, which saves', async () => {
  const { fake, select } = await openSettings(null)
  expect(select.value).toBe('')
  expect([...select.options].map((o) => o.textContent)).toEqual(['Claude’s default', 'Default', 'Accept edits', 'Plan', 'Don’t ask', 'Bypass permissions (dangerous)', 'Auto'])

  fireEvent.change(select, { target: { value: 'plan' } })

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { claudePermissionMode: 'plan' } }))
})

test('a saved default shows, bypass warns, and choosing Claude’s default clears it', async () => {
  const { fake, select } = await openSettings('bypassPermissions')
  expect(select.value).toBe('bypassPermissions')
  expect(screen.getByText('Claude runs commands and edits files without asking, in every new session.')).toBeTruthy()

  fireEvent.change(select, { target: { value: '' } })

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { claudePermissionMode: '' } }))
})
