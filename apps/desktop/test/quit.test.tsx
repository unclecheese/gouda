import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { QuitConcerns } from '@gouda/protocol/quit.ts'
import { ServiceProvider } from '../src/api/service.tsx'
import { fakeApi } from './fake-api.ts'

const tauri = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
  confirm: vi.fn(),
  api: null as unknown,
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (channel: string, handler: (event: { payload: unknown }) => void) => {
    tauri.listeners.set(channel, handler)
    return () => tauri.listeners.delete(channel)
  },
}))
vi.mock('@tauri-apps/plugin-dialog', () => ({ confirm: tauri.confirm }))
vi.mock('../src/api/client.ts', () => ({ createApiClient: () => tauri.api }))

beforeEach(() => {
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  tauri.listeners.clear()
  tauri.invoke.mockReset().mockImplementation(async (command: string) => (command === 'service_endpoint' ? { port: 1, token: 't' } : undefined))
  tauri.confirm.mockReset()
})
afterEach(() => {
  cleanup()
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

async function quitWith(concerns: QuitConcerns) {
  const fake = fakeApi({ '/v1/quit-concerns': concerns })
  tauri.api = { ...fake.api, close() {} }
  render(() => <ServiceProvider>app</ServiceProvider>)
  await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('service_endpoint'))
  await waitFor(() => expect(tauri.listeners.has('quit-requested')).toBe(true))
  tauri.listeners.get('quit-requested')!({ payload: null })
}

test('quitting brings the window back and lists the sessions, runs and schedules it would stop, and quits once confirmed', async () => {
  tauri.confirm.mockResolvedValue(true)
  await quitWith({ sessions: ['Fix the header', 'Tidy CSS'], runs: [{ id: 'r1', name: 'Nightly' }], schedules: 3 })

  await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('confirm_quit'))
  expect(tauri.invoke.mock.calls.map(([command]) => command)).toEqual(['service_endpoint', 'show_window', 'confirm_quit'])
  const [message, options] = tauri.confirm.mock.calls[0]!
  expect(options).toMatchObject({ title: 'Quit Gouda?', okLabel: 'Quit' })
  expect(message).toContain('2 sessions are still working: Fix the header, Tidy CSS.')
  expect(message).toContain('A workflow run is still going: Nightly.')
  expect(message).toContain('3 schedules are on, and won’t run while Gouda is quit.')
})

test('quitting stays put when the question is turned down', async () => {
  tauri.confirm.mockResolvedValue(false)
  await quitWith({ sessions: [], runs: [], schedules: 1 })

  await waitFor(() => expect(tauri.confirm).toHaveBeenCalled())
  expect(tauri.confirm.mock.calls[0]![0]).toContain('A schedule is on, and won’t run while Gouda is quit.')
  expect(tauri.invoke).not.toHaveBeenCalledWith('confirm_quit')
})

test('quitting with nothing running and no schedules on goes without asking', async () => {
  await quitWith({ sessions: [], runs: [], schedules: 0 })

  await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('confirm_quit'))
  expect(tauri.confirm).not.toHaveBeenCalled()
  expect(tauri.invoke).not.toHaveBeenCalledWith('show_window')
})
