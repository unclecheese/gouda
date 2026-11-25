import { cleanup, fireEvent, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { mountShell } from './pr-support.tsx'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
})

const NOTICE = "GitHub turned down Gouda's sign-in, so Gouda signed out. Pull requests won't refresh until you reconnect."

test('a sign-out GitHub forced is shown at launch, and Reconnect opens GitHub settings', async () => {
  mountShell({ '/v1/github/account': { connected: false, signedOutAt: Date.UTC(2026, 10, 25) } })
  expect(await screen.findByText(NOTICE)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
  await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
  expect(await screen.findByText(/GitHub turned down Gouda's sign-in on .+, so Gouda signed out\./)).toBeTruthy()
  expect(screen.queryByText(NOTICE)).toBeNull()
})

test('the sign-out notice comes with the account event, once, stays put, and goes when GitHub is connected again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const fake = mountShell()
  await screen.findAllByText('feature')
  fake.emit('github:account', { connected: false, signedOutAt: 1 })
  fake.emit('github:account', { connected: false, signedOutAt: 1 })
  await waitFor(() => expect(screen.getAllByText(NOTICE)).toHaveLength(1))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(screen.getAllByText(NOTICE)).toHaveLength(1)
  fake.emit('github:account', { connected: true, login: 'octocat', avatarUrl: null, scopes: [] })
  await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull())
})

test('disconnecting on purpose shows no notice', async () => {
  const fake = mountShell()
  await screen.findAllByText('feature')
  fake.emit('github:account', { connected: false })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(screen.queryByText(NOTICE)).toBeNull()
})
