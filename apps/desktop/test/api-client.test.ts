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

test('JSON requests and byte requests fail the same way, with the service error or the status text', async () => {
  FakeSocket.install()
  const replies: Response[] = []
  vi.stubGlobal('fetch', vi.fn(async () => replies.shift()!))
  const client = createApiClient({ port: 1, token: 't' })
  const failed = (status: number, body: string, statusText = '') => new Response(body, { status, statusText })

  replies.push(failed(404, JSON.stringify({ error: 'not_found', message: 'No such file.' })), failed(404, JSON.stringify({ error: 'not_found', message: 'No such file.' })))
  await expect(client.get('/x')).rejects.toMatchObject({ name: 'Error', status: 404, code: 'not_found', message: 'No such file.' })
  await expect(client.blob('/x')).rejects.toMatchObject({ status: 404, code: 'not_found', message: 'No such file.' })

  replies.push(failed(502, '<html>Bad gateway</html>', 'Bad Gateway'), failed(502, '<html>Bad gateway</html>', 'Bad Gateway'))
  await expect(client.get('/x')).rejects.toMatchObject({ status: 502, code: 'error', message: 'Bad Gateway' })
  await expect(client.blob('/x')).rejects.toMatchObject({ status: 502, code: 'error', message: 'Bad Gateway' })

  replies.push(new Response(new Uint8Array([1, 2, 3])))
  expect((await client.blob('/x')).size).toBe(3)
  client.close()
})
