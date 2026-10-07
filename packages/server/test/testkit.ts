import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { createService, type ServiceOptions } from '../src/service.ts'

export type EventMessage = { channel: string; payload: unknown }

export type TestService = Awaited<ReturnType<typeof bootService>>

export async function bootService(options: Partial<ServiceOptions> = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'gouda-test-'))
  const service = createService({
    dataKey: '0'.repeat(64),
    env: process.env,
    ...options,
    dataDir,
  })
  const { port, token } = await service.listen(0)
  const url = `http://127.0.0.1:${port}`

  async function request(method: string, path: string, body?: unknown) {
    const res = await fetch(url + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function events() {
    const ws = new WebSocket(`${url.replace('http', 'ws')}/v1/events?token=${token}`)
    const received: EventMessage[] = []
    const waiters: Array<{ match: (m: EventMessage) => boolean; resolve: (m: EventMessage) => void }> = []
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as EventMessage
      received.push(message)
      for (const waiter of [...waiters]) {
        if (waiter.match(message)) {
          waiters.splice(waiters.indexOf(waiter), 1)
          waiter.resolve(message)
        }
      }
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    return {
      received,
      next(match: (m: EventMessage) => boolean, timeoutMs = 10_000): Promise<EventMessage> {
        const existing = received.find(match)
        if (existing) {
          received.splice(received.indexOf(existing), 1)
          return Promise.resolve(existing)
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Timed out waiting for event')), timeoutMs)
          waiters.push({ match, resolve: (m) => { clearTimeout(timer); received.splice(received.indexOf(m), 1); resolve(m) } })
        })
      },
      close: () => ws.close(),
    }
  }

  return {
    url,
    token,
    dataDir,
    service,
    get: (path: string) => request('GET', path),
    post: (path: string, body?: unknown) => request('POST', path, body ?? {}),
    put: (path: string, body: unknown) => request('PUT', path, body),
    patch: (path: string, body: unknown) => request('PATCH', path, body),
    del: (path: string) => request('DELETE', path),
    events,
    async close() {
      await service.close()
      if (!options.dataDir) await rm(dataDir, { recursive: true, force: true })
    },
  }
}
