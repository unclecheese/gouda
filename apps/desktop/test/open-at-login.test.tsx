import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'
import { fakeApi } from './fake-api.ts'

const tauri = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
  loginItem: { isEnabled: vi.fn(), enable: vi.fn(), disable: vi.fn() },
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (channel: string, handler: (event: { payload: unknown }) => void) => {
    tauri.listeners.set(channel, handler)
    return () => tauri.listeners.delete(channel)
  },
}))
vi.mock('@tauri-apps/plugin-autostart', () => tauri.loginItem)

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  tauri.listeners.clear()
  tauri.invoke.mockReset().mockResolvedValue(undefined)
  tauri.loginItem.isEnabled.mockReset().mockResolvedValue(false)
  tauri.loginItem.enable.mockReset().mockResolvedValue(undefined)
  tauri.loginItem.disable.mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
  cleanup()
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

async function openSettings() {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 }, '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
    '/v1/workflows/summary': { runs: [], next: null, paused: 'none' }, '/v1/workflow-runs/worktrees': [],
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  await waitFor(() => expect(tauri.listeners.has('menu')).toBe(true))
  tauri.listeners.get('menu')!({ payload: 'settings' })
  return (await screen.findByLabelText('Open at login, in the menu bar')) as HTMLInputElement
}

test('opening at login is off by default, and switching it on adds the login item', async () => {
  const toggle = await openSettings()
  await waitFor(() => expect(tauri.loginItem.isEnabled).toHaveBeenCalled())
  expect(toggle.checked).toBe(false)

  fireEvent.click(toggle)

  await waitFor(() => expect(tauri.loginItem.enable).toHaveBeenCalled())
  expect(tauri.loginItem.disable).not.toHaveBeenCalled()
  expect(toggle.checked).toBe(true)
})

test('switching opening at login off removes the login item', async () => {
  tauri.loginItem.isEnabled.mockResolvedValue(true)
  const toggle = await openSettings()
  await waitFor(() => expect(toggle.checked).toBe(true))

  fireEvent.click(toggle)

  await waitFor(() => expect(tauri.loginItem.disable).toHaveBeenCalled())
  expect(tauri.loginItem.enable).not.toHaveBeenCalled()
  expect(toggle.checked).toBe(false)
})

test('a login item that can’t be changed says why and shows what’s really set', async () => {
  tauri.loginItem.enable.mockRejectedValue('Operation not permitted')
  const toggle = await openSettings()
  await waitFor(() => expect(tauri.loginItem.isEnabled).toHaveBeenCalledTimes(1))

  fireEvent.click(toggle)

  await screen.findByText('Couldn’t change opening at login: Operation not permitted')
  expect(toggle.checked).toBe(false)
})

test('outside the app there is no login item to offer', async () => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 }, '/v1/github/account': { connected: false }, '/v1/docker/info': { available: false },
  })
  render(() => <StaticServiceProvider client={fake.api}><App /></StaticServiceProvider>)
  await screen.findByText('main', { selector: '.wt-name' })
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  await screen.findByLabelText('Keep the Mac awake while Claude or a run is working')

  expect(screen.queryByLabelText('Open at login, in the menu bar')).toBeNull()
  expect(tauri.loginItem.isEnabled).not.toHaveBeenCalled()
})
