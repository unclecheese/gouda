import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { GitHubSettings } from '@gouda/plugin-github/client/GitHubSettings.tsx'
import { fakeApi } from './fake-api.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

test('connecting shows the device code, opens GitHub, and polls until connected', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const fake = fakeApi({
    '/v1/github/account': { connected: false },
    'POST /v1/github/device/start': { deviceCode: 'd1', userCode: 'WXYZ-9876', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 },
    'POST /v1/github/device/poll': { status: 'connected', account: { connected: true, login: 'octocat', avatarUrl: null, scopes: [] } },
  })
  const onOpen = vi.fn()
  render(() => <GitHubSettings api={fake.api} onOpen={onOpen} onError={(e) => { throw e }} />)
  fireEvent.click(await screen.findByText('connect github'))
  expect((await screen.findByLabelText('Device code')).textContent).toBe('WXYZ-9876')
  expect(onOpen).toHaveBeenCalledWith('https://github.com/login/device')
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await screen.findByText('octocat')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/github/device/poll', body: { deviceCode: 'd1' } })
})

test('a connected account can be disconnected', async () => {
  const fake = fakeApi({ '/v1/github/account': { connected: true, login: 'octocat', avatarUrl: null, scopes: [] } })
  render(() => <GitHubSettings api={fake.api} onOpen={() => {}} onError={(e) => { throw e }} />)
  fireEvent.click(await screen.findByText('disconnect'))
  expect(await screen.findByText('connect github')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/github/account' })
})
