import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ServiceProvider } from '../src/api/service.tsx'
import { App } from '../src/App.tsx'

const tauri = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  invoke: vi.fn(),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (channel: string, handler: (event: { payload: unknown }) => void) => {
    tauri.listeners.set(channel, handler)
    return () => tauri.listeners.delete(channel)
  },
}))

const REFUSED = 'Another Gouda (process 4242) is already using /Users/me/Library/Application Support/Gouda. Quit it, then try again.'

beforeEach(() => {
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  tauri.listeners.clear()
  tauri.invoke.mockReset().mockResolvedValue(null)
})
afterEach(() => {
  cleanup()
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

const mount = () => render(() => <ServiceProvider><App /></ServiceProvider>)

test('a service refused because another Gouda has the data folder says so, and can be tried again', async () => {
  mount()
  await waitFor(() => expect(tauri.listeners.has('service-failed')).toBe(true))
  await screen.findByText('Starting Gouda…')

  tauri.listeners.get('service-failed')!({ payload: REFUSED })

  await screen.findByText("Gouda's service won't start")
  expect(screen.getByText(REFUSED)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /try again/ }))
  await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('retry_service'))
  await screen.findByText('Starting Gouda…')
})

test('a refusal that came before the window loaded is shown too', async () => {
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command === 'service_endpoint') throw REFUSED
  })
  mount()

  await screen.findByText("Gouda's service won't start")
  expect(screen.getByText(REFUSED)).toBeTruthy()
})
