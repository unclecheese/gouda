import { afterEach, expect, test, vi } from 'vitest'
import { createApiClient } from '../src/api/client.ts'
import { FakeSocket } from './fake-socket.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('the events socket says when it comes back after a drop, and not when it first opens', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  FakeSocket.install()
  const client = createApiClient({ port: 1, token: 't' })
  const reconnected = vi.fn()
  const events = vi.fn()
  client.on('socket:reconnected', reconnected)
  client.on('git:*', events)
  await Promise.resolve()
  expect(reconnected).not.toHaveBeenCalled()
  FakeSocket.last().receive({ channel: 'git:status', payload: { worktreeId: 'w1' } })
  expect(events).toHaveBeenCalledWith({ worktreeId: 'w1' }, 'git:status')

  FakeSocket.last().close()
  await vi.advanceTimersByTimeAsync(500)
  expect(FakeSocket.instances).toHaveLength(2)
  expect(reconnected).toHaveBeenCalledTimes(1)
  client.close()
})
