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
const SETTINGS = { claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, needsInputSound: null, dockerConfirmDestructive: null, dockerShowStopped: null, keepAwake: null }

async function openSettings(keepAwake: boolean | null) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
    '/v1/settings': { ...SETTINGS, keepAwake },
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  return { fake, toggle: (await screen.findByLabelText('Keep the Mac awake while Claude or a run is working')) as HTMLInputElement }
}

test('keeping the Mac awake is on by default and can be switched off', async () => {
  const { fake, toggle } = await openSettings(null)
  expect(toggle.checked).toBe(true)
  fireEvent.click(toggle)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { keepAwake: false } }))
})

test('keeping the Mac awake can be switched back on', async () => {
  const { fake, toggle } = await openSettings(false)
  expect(toggle.checked).toBe(false)
  fireEvent.click(toggle)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { keepAwake: true } }))
})
