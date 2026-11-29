import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import { MAX_RESPONSE_BYTES, type ApiRequestSpec, type SendFailure, type SendResult, type SendSuccess } from '../src/contract.ts'
import { bootWithApi, echoServer, primaryWorktree, type Echo } from './support.ts'

let svc: TestService
let project: Project
let worktree: Worktree
let server: Awaited<ReturnType<typeof echoServer>>
let devServer: string | null
beforeEach(async () => {
  devServer = null
  svc = await bootWithApi({ devServerUrl: () => devServer })
  ;({ project, worktree } = await primaryWorktree(svc))
  server = await echoServer()
})
afterEach(async () => {
  await server.close()
  await svc.close()
})

const spec = (over: Partial<ApiRequestSpec> = {}): ApiRequestSpec => ({ method: 'GET', url: `${server.url}/`, headers: [], bodyMode: 'none', body: '', auth: { mode: 'none' }, vars: {}, ...over })
const send = (over: Partial<ApiRequestSpec> = {}) => svc.post(`/v1/worktrees/${worktree.id}/api/send`, spec(over))
const sent = async (over: Partial<ApiRequestSpec> = {}): Promise<{ result: SendSuccess; echo: Echo }> => {
  const res = await send(over)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const result = res.body as SendSuccess
  expect(result.ok).toBe(true)
  return { result, echo: JSON.parse(Buffer.from(result.bodyBase64, 'base64').toString('utf8')) as Echo }
}
const variable = (name: string, kind: string, value: string, enabled = true) => svc.post(`/v1/projects/${project.id}/api/variables`, { name, kind, value, enabled })

test('variables resolve from the builtins, then the project, then the request, field by field', async () => {
  await variable('BASE', 'value', server.url)
  await variable('WHO', 'value', 'project')
  await variable('OFF', 'value', 'never', false)
  const { result, echo } = await sent({
    url: '{{BASE}}/users/{{ branch }}?who={{WHO}}&off={{OFF}}',
    headers: [{ name: 'X-Worktree', value: '{{worktree}}', enabled: true }, { name: 'X-Skip', value: '{{nope}}', enabled: false }],
    vars: { WHO: 'request', OFF: 'override' },
  })
  expect(echo.url).toBe(`/users/${worktree.branch}?who=request&off=override`)
  expect(echo.headers['x-worktree']).toBe(worktree.path)
  expect(echo.headers['x-skip']).toBeUndefined()
  expect(result).toMatchObject({ status: 200, statusText: 'OK', redirected: false, truncated: false })
  expect(result.headers).toContainEqual(['x-served-by', 'echo'])
  expect(result.timeline.map((t) => t.group ?? 'none')).toContain('received')
})

test('a name nothing defines is refused before anything is sent, naming it', async () => {
  const res = await send({ url: '{{BASE}}/x', auth: { mode: 'bearer', token: '{{TOKEN}}' } })
  expect(res.status).toBe(422)
  expect(res.body).toMatchObject({ error: 'send_refused', message: "{{BASE}}, {{TOKEN}} aren't variables in this project. Add them under Variables." })
  expect((await send({ bodyMode: 'text', body: 'Hello {{name}}' })).status).toBe(200)
})

test('a secret and a command variable send their values but never show them', async () => {
  await variable('TOKEN', 'secret', 'tok-s3cret')
  await variable('SESSION', 'command', 'echo noise; printf "\\033[32msess-from-cmd\\033[0m\\n"')
  const { result, echo } = await sent({
    url: `${server.url}/q?t={{TOKEN}}`,
    headers: [{ name: 'X-Session', value: '{{SESSION}}', enabled: true }],
    auth: { mode: 'bearer', token: '{{TOKEN}}' },
  })
  expect(echo.headers.authorization).toBe('Bearer tok-s3cret')
  expect(echo.headers['x-session']).toBe('sess-from-cmd')
  expect(echo.url).toBe('/q?t=tok-s3cret')
  const shown = JSON.stringify(result.timeline) + result.url
  expect(shown).not.toContain('tok-s3cret')
  expect(shown).not.toContain('sess-from-cmd')
  expect(result.timeline).toContainEqual({ label: 'authorization', detail: 'Bearer ••••••', group: 'sent' })
})

test('a command variable runs in the worktree only when a request uses it, and a failure says how without its output', async () => {
  await variable('HERE', 'command', 'pwd')
  await variable('UNUSED', 'command', 'touch ran-unused')
  await variable('BROKEN', 'command', 'echo secret-on-stderr >&2; exit 3')
  const { echo } = await sent({ headers: [{ name: 'X-Here', value: '{{HERE}}', enabled: true }] })
  expect(echo.headers['x-here']).toMatch(new RegExp(`${worktree.path.split('/').pop()}$`))
  expect((await import('node:fs')).existsSync(`${worktree.path}/ran-unused`)).toBe(false)
  const res = await send({ headers: [{ name: 'X', value: '{{BROKEN}}', enabled: true }] })
  expect(res.body).toMatchObject({ error: 'send_refused', message: "The variable BROKEN's command exited with 3." })
  expect(JSON.stringify(res.body)).not.toContain('secret-on-stderr')
  await variable('OVERRIDDEN', 'command', 'touch ran-overridden; echo x')
  await sent({ headers: [{ name: 'X', value: '{{OVERRIDDEN}}', enabled: true }], vars: { OVERRIDDEN: 'mine' } })
  expect((await import('node:fs')).existsSync(`${worktree.path}/ran-overridden`)).toBe(false)
})

test('bodies go out serialised for their mode, with a default content type a header can override', async () => {
  const form = await sent({ method: 'POST', bodyMode: 'form', body: JSON.stringify([{ name: 'a b', value: 'c&d', enabled: true }, { name: 'off', value: 'x', enabled: false }]) })
  expect(form.echo).toMatchObject({ method: 'POST', body: 'a%20b=c%26d' })
  expect(form.echo.headers['content-type']).toBe('application/x-www-form-urlencoded')
  const json = await sent({ method: 'PUT', bodyMode: 'json', body: '{"n":1}', headers: [{ name: 'Content-Type', value: 'application/vnd.api+json', enabled: true }] })
  expect(json.echo).toMatchObject({ method: 'PUT', body: '{"n":1}' })
  expect(json.echo.headers['content-type']).toBe('application/vnd.api+json')
  const get = await sent({ bodyMode: 'text', body: 'ignored' })
  expect(get.echo.body).toBe('')
})

test('a 4xx is a response, and no response at all is a failure that says why', async () => {
  await server.close()
  server = await echoServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('nope')
  })
  const result = (await send()).body as SendResult
  expect(result).toMatchObject({ ok: true, status: 404, statusText: 'Not Found', size: 4 })
  const dead = server.url
  await server.close()
  server = await echoServer()
  const failed = (await send({ url: `${dead}/` })).body as SendFailure
  expect(failed).toMatchObject({ ok: false, code: 'ECONNREFUSED' })
  expect(failed.error).toMatch(/refused the connection/)
  expect(failed.timeline.at(-1)!.label).toBe('Time')
  expect((await send({ url: 'ftp://example.com/' })).body).toMatchObject({ message: 'Only http and https URLs can be sent.' })
  expect((await send({ url: 'not a url' })).status).toBe(422)
})

test('a body over 5 MB is cut off there', async () => {
  await server.close()
  server = await echoServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1024, 7))
  })
  const res = await send()
  expect(res.body).toMatchObject({ ok: true, size: MAX_RESPONSE_BYTES, truncated: true })
})

test('Cancel stops the send under way', async () => {
  await server.close()
  server = await echoServer(() => {})
  const pending = send()
  await new Promise((resolve) => setTimeout(resolve, 200))
  await svc.post(`/v1/worktrees/${worktree.id}/api/cancel`)
  const res = await pending
  expect(res).toMatchObject({ status: 409, body: { error: 'send_cancelled' } })
})

test('the builtins include the dev server while it runs', async () => {
  expect((await svc.get(`/v1/worktrees/${worktree.id}/api/builtins`)).body).toEqual({
    worktree: worktree.path, worktreeId: worktree.id, branch: worktree.branch, project: project.name, projectId: project.id,
  })
  devServer = `${server.url}/`
  expect((await svc.get(`/v1/worktrees/${worktree.id}/api/builtins`)).body).toMatchObject({ devServer: server.url })
  const { echo } = await sent({ url: '{{devServer}}/health' })
  expect(echo.url).toBe('/health')
})

test('a redirect is followed, and the result says where it ended', async () => {
  await server.close()
  server = await echoServer((req, res) => {
    if (req.url === '/old') {
      res.writeHead(302, { location: '/new' })
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('here')
  })
  const result = (await send({ url: `${server.url}/old` })).body as SendResult
  expect(result).toMatchObject({ ok: true, redirected: true, url: `${server.url}/new` })
})

test('a port fetch refuses is explained rather than reported as “bad port”', async () => {
  const { describeFailure } = await import('../src/server/send.ts')
  expect(describeFailure(new TypeError('fetch failed', { cause: new Error('bad port') }), new URL('http://127.0.0.1:6000/')).error).toBe('Port 6000 is one fetch refuses to connect to, as browsers do. Use another port.')
})
