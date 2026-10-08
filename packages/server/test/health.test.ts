import { afterEach, expect, test } from 'vitest'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

test('health answers with the bearer token', async () => {
  svc = await bootService()
  const res = await svc.get('/v1/health')
  expect(res.status).toBe(200)
  expect(res.body).toMatchObject({ ok: true, dataDir: svc.dataDir })
})

test('requests without the token are refused', async () => {
  svc = await bootService()
  const res = await fetch(`${svc.url}/v1/health`)
  expect(res.status).toBe(401)
})

test('the events socket refuses a bad token', async () => {
  svc = await bootService()
  const { default: WebSocket } = await import('ws')
  const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/events?token=nope`)
  const outcome = await new Promise<string>((resolve) => {
    ws.once('open', () => resolve('open'))
    ws.once('error', () => resolve('error'))
    ws.once('unexpected-response', (_req, res) => resolve(String(res.statusCode)))
  })
  expect(outcome).toBe('401')
})

test('plugins learn the base URL once the service is listening', async () => {
  let baseUrl: () => string = () => ''
  let early: unknown
  svc = await bootService({
    plugins: [{
      id: 'probe',
      init(ctx) {
        baseUrl = ctx.baseUrl
        early = (() => {
          try {
            return ctx.baseUrl()
          } catch (error) {
            return error
          }
        })()
      },
    }],
  })
  expect(early).toBeInstanceOf(Error)
  expect(baseUrl()).toBe(svc.url)
})
