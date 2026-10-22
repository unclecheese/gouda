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

async function openSettings(settings: Partial<Settings>) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
    '/v1/settings': { claudePath: null, ...settings },
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Settings pages' })).getByRole('button', { name: 'Notifications' }))
  await screen.findByLabelText('When a session needs you')
  return fake
}

const box = (label: string) => screen.getByLabelText(label) as HTMLInputElement

test('each notification switch is on unless turned off, and saves its own setting', async () => {
  const fake = await openSettings({ notifyFinished: false })
  expect(box('When a session needs you').checked).toBe(true)
  expect(box('When a session finishes a turn').checked).toBe(false)
  expect(box('When a session fails').checked).toBe(true)
  expect(box('Count worktrees waiting on you on the Dock icon').checked).toBe(true)
  expect(box('Chime when a session needs you').checked).toBe(true)

  fireEvent.click(box('When a session finishes a turn'))
  fireEvent.click(box('When a session fails'))
  fireEvent.click(box('Count worktrees waiting on you on the Dock icon'))
  await waitFor(() => expect(fake.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
    { notifyFinished: true }, { notifyError: false }, { dockBadge: false },
  ]))
})
