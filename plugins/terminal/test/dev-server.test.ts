import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, join } from 'node:path'
import { expect, test } from 'vitest'
import WebSocket from 'ws'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { DEFAULT_DEV_SERVER_SETTINGS, type DevServerSettings, type DevServerStatus } from '../src/contract.ts'
import { PORT_BAND_SIZE, PORT_BAND_START, portIsFree } from '../src/server/ports.ts'
import { terminalPlugin, type TerminalPlugin, type TerminalPluginOptions } from '../src/server/plugin.ts'
import { alive, closeAfter, closeNow, closeServerAfter, gone, pidFile, scratchDir, serve } from './dev-server-support.ts'

const plugins = new WeakMap<TestService, TerminalPlugin>()

async function setup(settings: Partial<DevServerSettings> = {}, options: Pick<TerminalPluginOptions, 'stopGraceMs' | 'isFree'> = {}) {
  const terminal = terminalPlugin({ shell: '/bin/sh', ...options })
  const svc = await bootService({
    plugins: [terminal],
    env: { ...process.env, SHELL: '/bin/sh', GITHUB_TOKEN: 'secret-github' },
  })
  closeAfter(svc)
  plugins.set(svc, terminal)
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  if (Object.keys(settings).length) expect((await svc.patch(`/v1/projects/${project.id}/dev-server/settings`, settings)).status).toBe(200)
  return { svc, project, worktree }
}

const start = async (svc: TestService, worktree: Worktree) => {
  const res = await svc.post(`/v1/worktrees/${worktree.id}/dev-server/start`)
  expect(res.status).toBe(200)
  return res.body as DevServerStatus
}
const stop = async (svc: TestService, worktree: Worktree) => (await svc.post(`/v1/worktrees/${worktree.id}/dev-server/stop`)).body as DevServerStatus
const status = async (svc: TestService, worktree: Worktree) => (await svc.get(`/v1/worktrees/${worktree.id}/dev-server`)).body as DevServerStatus
const logs = async (svc: TestService, worktree: Worktree) => plugins.get(svc)!.devServers()!.logs(worktree.id)

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise((resolve) => server.close(resolve))
  return port
}

test('a server is ready only once it answers, on the worktree’s own port with PORT and GOUDA_DEV_PORT set', async () => {
  const { svc, worktree } = await setup({ command: serve('--delay=600 --busy=2') })
  const events = await svc.events()

  const ready = await start(svc, worktree)
  expect(ready).toMatchObject({ worktreeId: worktree.id, state: 'ready', exitCode: null, error: null, terminalId: expect.any(String) })
  expect(ready.port).toBeGreaterThanOrEqual(PORT_BAND_START)
  expect(ready.port).toBeLessThan(PORT_BAND_START + PORT_BAND_SIZE)
  expect(ready.url).toBe(`http://127.0.0.1:${ready.port}`)
  expect(await (await fetch(ready.url!)).json()).toEqual({ path: '/', hits: 4 })

  const states = events.received.filter((m) => m.channel === 'dev-server:changed').map((m) => (m.payload as DevServerStatus).state)
  events.close()
  expect(states).toEqual(['starting', 'ready'])
  const text = await logs(svc, worktree)
  expect(text).toContain(`booting with PORT=${ready.port} GOUDA_DEV_PORT=${ready.port} GITHUB_TOKEN=\n`)
  expect(text).not.toContain('\x1b')
  expect(await status(svc, worktree)).toEqual(ready)
})

test('every server that isn’t stopped is listed together, and one stopped leaves the list', async () => {
  const { svc, worktree } = await setup({ command: serve() })
  expect((await svc.get('/v1/dev-servers')).body).toEqual([])

  const ready = await start(svc, worktree)
  expect((await svc.get('/v1/dev-servers')).body).toEqual([ready])

  await svc.post(`/v1/worktrees/${worktree.id}/dev-server/stop`)
  expect((await svc.get('/v1/dev-servers')).body).toEqual([])
})

test('the command’s {port} is the worktree’s port, and the URL takes port mode’s path and the ready path', async () => {
  const { svc, worktree } = await setup({ command: serve('--port={port}'), url: '/app', readyPath: 'health' })

  const ready = await start(svc, worktree)
  expect(ready.state).toBe('ready')
  expect(ready.url).toBe(`http://127.0.0.1:${ready.port}/app`)
  expect(await (await fetch(ready.url!)).json()).toEqual({ path: '/app', hits: 2 })
})

test('detect mode takes the first loopback URL the server prints, colour codes and all, as 127.0.0.1', async () => {
  const { svc, worktree } = await setup({ command: serve('--own-port --delay=300'), urlMode: 'detect' })

  const ready = await start(svc, worktree)
  expect(ready.state).toBe('ready')
  expect(ready.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  expect(ready.port).toBe(Number(new URL(ready.url!).port))
  expect(ready.port).not.toBe(Number((await logs(svc, worktree)).match(/PORT=(\d+)/)![1]))
  expect((await fetch(ready.url!)).status).toBe(200)
})

test('fixed mode waits on the URL as given', async () => {
  const port = await freePort()
  const { svc, worktree } = await setup({ command: serve(`--port=${port} --delay=300`), urlMode: 'fixed', url: `http://127.0.0.1:${port}/` })

  const ready = await start(svc, worktree)
  expect(ready).toMatchObject({ state: 'ready', url: `http://127.0.0.1:${port}/`, port })
})

test('a server that exits before it’s ready fails with its exit code and the end of its output', async () => {
  const { svc, worktree } = await setup({ command: serve('--exit=3') })

  const failed = await start(svc, worktree)
  expect(failed).toMatchObject({ state: 'failed', exitCode: 3 })
  expect(failed.error).toBe('The dev server exited with code 3 before it was ready.')
  expect(failed.tail).toMatch(/could not start: config is broken$/)
  expect(await logs(svc, worktree)).toContain('could not start: config is broken')
})

test('a command that exits cleanly before the server is ready is told it has to keep running', async () => {
  const { svc, worktree } = await setup({ command: 'echo started in the background' })

  const failed = await start(svc, worktree)
  expect(failed).toMatchObject({ state: 'failed', exitCode: 0 })
  expect(failed.error).toBe(
    'The dev server exited with code 0 before it was ready. Its command is the server, so it has to keep running: one that starts the server in the background and exits can follow its logs after.',
  )
})

test('a local https server with a certificate of its own is ready once it answers', async () => {
  const tls = scratchDir()
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(tls, 'key.pem'), '-out', join(tls, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' })
  const { svc, worktree } = await setup({ command: serve(`--tls=${tls}`), urlMode: 'command', urlCommand: 'echo https://127.0.0.1:{port}' })

  const ready = await start(svc, worktree)
  expect(ready).toMatchObject({ state: 'ready', url: `https://127.0.0.1:${ready.port}` })
})

test('a server that never answers fails at the timeout, and its process group is stopped', async () => {
  const grandchild = pidFile('grandchild')
  const { svc, worktree } = await setup({ command: serve(`--delay=60000 --grandchild=${grandchild.path}`), readyTimeoutSeconds: 5 })

  const failed = await start(svc, worktree)
  expect(failed).toMatchObject({ state: 'failed', exitCode: null })
  expect(failed.error).toBe("The dev server wasn't ready within 5s.")
  expect(failed.tail).toMatch(/^booting with/)
  expect(await gone(await grandchild.read())).toBe(true)
})

test('command mode takes the last line the URL command prints, run in the worktree with the server’s port', async () => {
  const { svc, worktree } = await setup({
    command: serve(),
    urlMode: 'command',
    urlCommand: 'echo "working it out"; echo "http://127.0.0.1:{port}/$(basename "$PWD")"',
  })

  const ready = await start(svc, worktree)
  expect(ready.state).toBe('ready')
  expect(ready.url).toBe(`http://127.0.0.1:${ready.port}/${basename(worktree.path)}`)
})

test('a URL command that can’t answer yet runs again until it does', async () => {
  const { svc, worktree } = await setup({
    command: `(sleep 1 && touch url.ready) & ${serve()}`,
    urlMode: 'command',
    urlCommand: 'test -f url.ready && echo http://127.0.0.1:$PORT || { echo "not up yet" >&2; exit 1; }',
  })

  const ready = await start(svc, worktree)
  expect(ready.state).toBe('ready')
  expect(ready.url).toBe(`http://127.0.0.1:${ready.port}`)
})

test('a URL command that never gives a URL fails the start at the timeout, saying what it printed', async () => {
  const { svc, worktree } = await setup({ command: serve(), urlMode: 'command', urlCommand: 'echo nope', readyTimeoutSeconds: 2 })
  const failed = await start(svc, worktree)
  expect(failed).toMatchObject({ state: 'failed', url: null })
  expect(failed.error).toBe("The dev server wasn't ready within 2s. Its URL command printed “nope”, which isn't an http or https URL.")

  await svc.patch(`/v1/projects/${worktree.projectId}/dev-server/settings`, { urlCommand: 'echo broken >&2; exit 4' })
  expect((await start(svc, worktree)).error).toBe("The dev server wasn't ready within 2s. Its URL command exited with code 4: broken")
})

test('a crash after it’s ready is recorded with the tail and not restarted, until it’s started again', async () => {
  const { svc, worktree } = await setup({ command: serve('--crash-after=500') })
  const events = await svc.events()

  expect((await start(svc, worktree)).state).toBe('ready')
  const crashed = (await events.next((m) => m.channel === 'dev-server:changed' && (m.payload as DevServerStatus).state === 'crashed')).payload as DevServerStatus
  expect(crashed).toMatchObject({ state: 'crashed', exitCode: 4 })
  expect(crashed.error).toBe('The dev server exited with code 4.')
  expect(crashed.tail).toMatch(/fatal: out of cheese$/)
  await new Promise((r) => setTimeout(r, 400))
  expect(await status(svc, worktree)).toEqual(crashed)
  events.close()

  expect((await start(svc, worktree)).state).toBe('ready')
})

test('a server killed after it’s ready says which signal killed it', async () => {
  const pid = pidFile('server')
  const { svc, worktree } = await setup({ command: serve(`--pidfile=${pid.path}`) })
  const events = await svc.events()
  expect((await start(svc, worktree)).state).toBe('ready')

  process.kill(await pid.read(), 'SIGKILL')

  const crashed = (await events.next((m) => m.channel === 'dev-server:changed' && (m.payload as DevServerStatus).state === 'crashed')).payload as DevServerStatus
  events.close()
  expect(crashed).toMatchObject({ state: 'crashed', exitCode: null })
  expect(crashed.error).toBe('The dev server was killed (SIGKILL).')
  expect(crashed.tail).toMatch(/^booting with/)
})

test('starting twice at once starts one server', async () => {
  const pid = pidFile('server')
  const { svc, worktree } = await setup({ command: serve(`--delay=300 --pidfile=${pid.path}`) })

  const [first, second] = await Promise.all([start(svc, worktree), start(svc, worktree)])
  expect(second).toEqual(first)
  const third = await start(svc, worktree)
  expect(third).toEqual(first)
  expect(alive(await pid.read())).toBe(true)
  expect(((await svc.get(`/v1/terminals?worktreeId=${worktree.id}`)).body as unknown[])).toEqual([])
})

test('stop takes the whole process group with it, and forgets the output', async () => {
  const grandchild = pidFile('grandchild')
  const { svc, worktree } = await setup({ command: serve(`--grandchild=${grandchild.path}`) })
  await start(svc, worktree)
  const pid = await grandchild.read()
  expect(alive(pid)).toBe(true)

  expect(await stop(svc, worktree)).toEqual({ worktreeId: worktree.id, state: 'stopped', url: null, port: null, terminalId: null, exitCode: null, error: null, tail: null })
  expect(await gone(pid)).toBe(true)
  expect(await logs(svc, worktree)).toBe('')
})

test('what ignores SIGTERM is killed after the grace', async () => {
  const grandchild = pidFile('grandchild')
  const { svc, worktree } = await setup({ command: serve(`--grandchild=${grandchild.path} --stubborn`) }, { stopGraceMs: 300 })
  await start(svc, worktree)
  const pid = await grandchild.read()
  await grandchild.up()

  await stop(svc, worktree)
  expect(await gone(pid)).toBe(true)
})

test('archiving a worktree stops its server, grandchildren too', async () => {
  const grandchild = pidFile('grandchild')
  const { svc, project } = await setup({ command: serve(`--grandchild=${grandchild.path}`) })
  const worktree = await createWorktree(svc, project, { name: 'feature' })
  await start(svc, worktree)
  const pid = await grandchild.read()

  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`, { force: true })).status).toBe(200)
  expect(await gone(pid)).toBe(true)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/dev-server/start`)).body).toMatchObject({ error: 'worktree_unavailable' })
})

test('closing the service stops every server, grandchildren too', async () => {
  const grandchild = pidFile('grandchild')
  const { svc, worktree } = await setup({ command: serve(`--grandchild=${grandchild.path}`) })
  await start(svc, worktree)
  const pid = await grandchild.read()

  await closeNow(svc)
  expect(await gone(pid)).toBe(true)
})

test('each worktree keeps its own port, and gets another when something else takes it', async () => {
  const { svc, project, worktree } = await setup({ command: serve() })
  const other = await createWorktree(svc, project, { name: 'other' })

  const a = await start(svc, worktree)
  const b = await start(svc, other)
  expect(a.port).not.toBe(b.port)
  await stop(svc, worktree)
  await stop(svc, other)
  expect((await start(svc, other)).port).toBe(b.port)
  expect((await start(svc, worktree)).port).toBe(a.port)

  await stop(svc, worktree)
  const squatter = createServer()
  closeServerAfter(squatter)
  await new Promise<void>((resolve) => squatter.listen(a.port!, '127.0.0.1', resolve))
  const moved = await start(svc, worktree)
  expect(moved.state).toBe('ready')
  expect(moved.port).not.toBe(a.port)
  expect(moved.port).not.toBe(b.port)
})

test('two worktrees starting at once never share a port', async () => {
  let only = PORT_BAND_START + PORT_BAND_SIZE - 1
  while (!(await portIsFree(only))) only--
  const isFree = async (port: number) => port === only && new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 50))
  const { svc, project, worktree } = await setup({ command: serve() }, { isFree })
  const other = await createWorktree(svc, project, { name: 'other' })

  const both = await Promise.all([worktree, other].map((tree) => svc.post(`/v1/worktrees/${tree.id}/dev-server/start`)))

  expect(both.map((res) => res.status)).toEqual([200, 200])
  const [ready, failed] = both.map((res) => res.body as DevServerStatus).sort((a) => (a.state === 'ready' ? -1 : 1))
  expect(ready).toMatchObject({ state: 'ready', port: only })
  expect(failed).toMatchObject({ state: 'failed', error: 'Every port from 41000 to 41999 is taken.' })
})

/** Opens the server's terminal in a view, the way its Logs pane does, until the service closes. */
async function view(svc: TestService, terminalId: string | null) {
  const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/terminals/${terminalId}/stream?token=${svc.token}`)
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject))
}

test('at most six run at once: a seventh stops the least recently used one nobody has open, and is refused while each one is open', async () => {
  const { svc, project, worktree } = await setup({ command: serve() })
  const trees = [worktree]
  for (let i = 1; i < 7; i++) trees.push(await createWorktree(svc, project, { name: `w${i}` }))
  const started: DevServerStatus[] = []
  for (const tree of trees.slice(0, 6)) started.push(await start(svc, tree))
  await logs(svc, trees[0]!)
  await view(svc, started[1]!.terminalId)

  const seventh = await start(svc, trees[6]!)
  expect(seventh.state).toBe('ready')
  const states = async () => (await Promise.all(trees.map((tree) => status(svc, tree)))).map((s) => s.state)
  expect(await states()).toEqual(['ready', 'ready', 'stopped', 'ready', 'ready', 'ready', 'ready'])

  for (const open of [started[0]!, started[3]!, started[4]!, started[5]!, seventh]) await view(svc, open.terminalId)
  const refused = await svc.post(`/v1/worktrees/${trees[2]!.id}/dev-server/start`)
  expect(refused.status).toBe(409)
  expect(refused.body).toMatchObject({ error: 'dev_servers_busy', message: '6 dev servers are already running, and each one is in use. Stop one, then try again.' })
  expect(await states()).toEqual(['ready', 'ready', 'stopped', 'ready', 'ready', 'ready', 'ready'])
})

test('a server stopped while it waits for room at the cap stays stopped', async () => {
  const stopping = join(scratchDir(), 'stopping')
  const { svc, project, worktree } = await setup({ command: serve(`--slow-stop=2000 --stopping=${stopping}`) })
  const trees = [worktree]
  for (let i = 1; i < 7; i++) trees.push(await createWorktree(svc, project, { name: `w${i}` }))
  for (const tree of trees.slice(0, 6)) await start(svc, tree)

  const seventh = svc.post(`/v1/worktrees/${trees[6]!.id}/dev-server/start`)
  await waitFor(async () => existsSync(stopping))
  expect(await stop(svc, trees[6]!)).toMatchObject({ state: 'stopped' })

  expect((await seventh).body).toMatchObject({ state: 'stopped', terminalId: null })
  expect(await status(svc, trees[6]!)).toMatchObject({ state: 'stopped', terminalId: null })
})

test('a project without a command refuses to start one', async () => {
  const { svc, worktree } = await setup()

  const res = await svc.post(`/v1/worktrees/${worktree.id}/dev-server/start`)
  expect(res.status).toBe(409)
  expect(res.body).toMatchObject({ error: 'no_dev_server', message: 'This project has no dev server command. Set one in Project settings.' })
  expect(await status(svc, worktree)).toMatchObject({ state: 'stopped' })
})

test('settings default, refuse what makes no sense, and say which projects are configured', async () => {
  const { svc, project } = await setup()
  const path = `/v1/projects/${project.id}/dev-server/settings`
  expect((await svc.get(path)).body).toEqual(DEFAULT_DEV_SERVER_SETTINGS)
  expect((await svc.get('/v1/dev-server/configured')).body).toEqual([])
  const events = await svc.events()

  expect((await svc.patch(path, { urlMode: 'guess' })).body).toMatchObject({ error: 'invalid_setting', message: 'urlMode is port, detect, fixed or command.' })
  expect((await svc.patch(path, { command: 'pnpm dev', urlMode: 'command' })).body).toMatchObject({ message: 'Give the command that prints the URL.' })
  expect((await svc.patch(path, { readyTimeoutSeconds: 0 })).body).toMatchObject({ error: 'invalid_setting' })
  expect((await svc.patch(path, { command: 'pnpm dev', urlMode: 'fixed', url: 'localhost:3000' })).body).toMatchObject({ message: 'A fixed URL starts with http:// or https://.' })
  expect((await svc.patch(path, { colour: 'red' })).body).toMatchObject({ error: 'unknown_setting' })

  const saved = await svc.patch(path, { command: ' pnpm dev --port {port} ', readyPath: 'health', readyTimeoutSeconds: 90 })
  expect(saved.body).toEqual({ ...DEFAULT_DEV_SERVER_SETTINGS, command: 'pnpm dev --port {port}', readyPath: '/health', readyTimeoutSeconds: 90 })
  expect((await svc.get(path)).body).toEqual(saved.body)
  expect((await events.next((m) => m.channel === 'dev-server:configured')).payload).toEqual([project.id])
  expect((await svc.get('/v1/dev-server/configured')).body).toEqual([project.id])

  await svc.patch(path, { command: '' })
  expect((await events.next((m) => m.channel === 'dev-server:configured')).payload).toEqual([])
  events.close()
})

test('ports are stable per worktree, skip ports other worktrees hold, and move off a taken one', async () => {
  const { pickPort, seedPort } = await import('../src/server/ports.ts')
  const free = (taken: number[]) => async (port: number) => !taken.includes(port)
  const seed = seedPort('w1')
  expect(seedPort('w1')).toBe(seed)
  expect(await pickPort('w1', null, new Set(), free([]))).toBe(seed)
  expect(await pickPort('w1', null, new Set([seed]), free([]))).toBe(seed + 1 < PORT_BAND_START + PORT_BAND_SIZE ? seed + 1 : PORT_BAND_START)
  expect(await pickPort('w1', 41500, new Set(), free([]))).toBe(41500)
  expect(await pickPort('w1', seed, new Set(), free([seed]))).not.toBe(seed)
  expect(await pickPort('w1', null, new Set(), async () => false)).toBeNull()
})
