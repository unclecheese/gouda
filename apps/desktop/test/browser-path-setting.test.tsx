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

async function openSettings(browserPath: string | null) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
    '/v1/settings': { ...SETTINGS, browserPath },
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Settings pages' })).getByRole('button', { name: 'Claude' }))
  return { fake, input: (await screen.findByLabelText(/^Browser for Claude/)) as HTMLInputElement }
}

test('the browser path is blank by default, says Chrome is used, and saves a path', async () => {
  const { fake, input } = await openSettings(null)
  expect(input.value).toBe('')
  expect(screen.getByText(/Gouda uses Google Chrome or Chromium/)).toBeTruthy()

  fireEvent.change(input, { target: { value: '  /Applications/Brave Browser.app/Contents/MacOS/Brave Browser ' } })

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { browserPath: '  /Applications/Brave Browser.app/Contents/MacOS/Brave Browser ' } }))
})

test('a saved browser path shows, and clearing it saves blank', async () => {
  const { fake, input } = await openSettings('/opt/chromium')
  expect(input.value).toBe('/opt/chromium')

  fireEvent.change(input, { target: { value: '' } })

  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'PATCH', path: '/v1/settings', body: { browserPath: '' } }))
})
