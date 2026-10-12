import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { bootWithAgents, callAskedTool, callTool, newSession, primaryWorktree, transcript } from '@gouda/plugin-agents/test/support.ts'
import { DECLINED } from '@gouda/plugin-agents/server/tools.ts'
import type { DevServerStatus } from '@gouda/plugin-terminal/contract.ts'
import { terminalPlugin } from '@gouda/plugin-terminal/server/plugin.ts'
import { closeAfter, closeServerAfter, serve } from '@gouda/plugin-terminal/test/dev-server-support.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { browserPlugin } from '../src/server/plugin.ts'
import { BrowserPool, MAX_BROWSER_SESSIONS, NO_BROWSER, NOTHING_OPEN } from '../src/server/pool.ts'
import { fakeLaunch, PNG } from './fake-browser.ts'

async function boot(options: { command?: string; installed?: string[]; idleMs?: number } = {}) {
  const fake = fakeLaunch(options.installed)
  const terminal = terminalPlugin({ shell: '/bin/sh', stopGraceMs: 300 })
  const browser = browserPlugin({ devServers: () => terminal.devServers(), launch: fake.launch, idleMs: options.idleMs })
  const { svc } = await bootWithAgents({ tools: [...terminal.agentTools, ...browser.agentTools], plugins: [terminal, browser] })
  closeAfter(svc)
  const worktree = await primaryWorktree(svc)
  if (options.command !== '') expect((await svc.patch(`/v1/projects/${worktree.projectId}/dev-server/settings`, { command: options.command ?? serve() })).status).toBe(200)
  return { svc, worktree, fake }
}

/** A loopback site with a titled page, a redirect that stays and one that leaves for another origin. */
async function site() {
  const server = createServer((req, res) => {
    if (req.url === '/stay') return res.writeHead(302, { location: '/' }).end()
    if (req.url === '/away') return res.writeHead(302, { location: 'https://evil.example/landing' }).end()
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Home</title><button>Save</button>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closeServerAfter(server)
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

/** Gouda's own shutdown handles these signals, so Playwright never exits the service under it. */
const QUIET = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }

const requests = async (svc: TestService, sessionId: string) => (await transcript(svc, sessionId)).filter((e) => e.type === 'request')

const ok = async (svc: TestService, sessionId: string, tool: string, input: object = {}) => {
  const call = await callTool(svc, sessionId, tool, input)
  expect(call, call.output).toMatchObject({ status: 'completed' })
  return call
}

test('opening a path starts the dev server and opens it there, returning the URL, title, status and a snapshot', async () => {
  const { svc, worktree, fake } = await boot()
  const session = await newSession(svc, worktree)

  const call = await ok(svc, session.id, 'browser_open', { path: '/settings' })

  const dev = (await svc.get(`/v1/worktrees/${worktree.id}/dev-server`)).body as DevServerStatus
  expect(dev.state).toBe('ready')
  const url = `http://127.0.0.1:${dev.port}/settings`
  expect(fake.pages()[0]!.requested).toEqual([url])
  expect(call.title).toBe('Opened /settings')
  expect(call.output!.split('\n')).toEqual([
    `URL: ${url}`,
    'Title: ',
    'Status: 200',
    '',
    '- RootWebArea "Settings" [e1]',
    '  - textbox "Email" [e2]',
    '  - button "Save" [e3]',
  ])
  expect(fake.attempts).toEqual([{ channel: 'chrome', ...QUIET }])
  expect(fake.contexts()[0]!.options).toEqual({ viewport: { width: 1280, height: 800 } })
  expect(await requests(svc, session.id)).toEqual([])
})

test('a path needs a dev server command', async () => {
  const { svc, worktree, fake } = await boot({ command: '' })
  const session = await newSession(svc, worktree)

  const call = await callTool(svc, session.id, 'browser_open', { path: '/' })

  expect(call).toMatchObject({ status: 'failed', output: expect.stringContaining('This project has no dev server command.') })
  expect(fake.pages().flatMap((p) => p.requested)).toEqual([])
})

test('loopback URLs open unasked, and any other site asks once per session', async () => {
  const { svc, worktree, fake } = await boot()
  const local = await site()
  const session = await newSession(svc, worktree)

  expect((await ok(svc, session.id, 'browser_open', { url: `${local}/` })).output).toContain('Title: Home')

  const declined = await callAskedTool(svc, session.id, 'browser_open', { url: 'https://example.com/docs' }, 'reject')
  expect(declined.request).toMatchObject({ title: "Open https://example.com/docs in Claude's browser" })
  expect(declined.request).not.toHaveProperty('body')
  expect(declined.call).toMatchObject({ status: 'failed', output: DECLINED })
  expect(fake.pages()[0]!.requested).toEqual([`${local}/`])

  const allowed = await callAskedTool(svc, session.id, 'browser_open', { url: 'https://example.com/docs' }, 'allow')
  expect(allowed.call).toMatchObject({ status: 'completed', title: "Opened https://example.com/docs in Claude's browser" })
  await ok(svc, session.id, 'browser_open', { url: 'https://example.com/other' })
  expect(fake.pages()[0]!.requested).toEqual([`${local}/`, 'https://example.com/docs', 'https://example.com/other'])
  expect(await requests(svc, session.id)).toHaveLength(2)

  const another = await newSession(svc, worktree)
  expect((await callAskedTool(svc, another.id, 'browser_open', { url: 'https://example.com/docs' }, 'reject')).request).toMatchObject({ kind: 'permission' })
  expect(fake.pages()).toHaveLength(1)
})

test('a redirect to a site the session hasn’t allowed is stopped, and one that stays put isn’t', async () => {
  const { svc, worktree, fake } = await boot()
  const local = await site()
  const session = await newSession(svc, worktree)

  expect((await ok(svc, session.id, 'browser_open', { url: `${local}/stay` })).output).toContain(`URL: ${local}/`)
  const away = await callTool(svc, session.id, 'browser_open', { url: `${local}/away` })

  expect(away).toMatchObject({ status: 'failed', output: expect.stringContaining('Gouda stopped') })
  expect(away.output).toContain('https://evil.example/landing')
  expect(fake.pages()[0]!.requested).toEqual([`${local}/stay`, `${local}/`, `${local}/away`])
  expect((await ok(svc, session.id, 'browser_console', { errorsOnly: true })).output).toContain('[blocked] Gouda stopped a navigation to https://evil.example/landing')
})

test('a popup the page opens is closed before it requests anything, and the console says so', async () => {
  const { svc, worktree, fake } = await boot()
  const session = await newSession(svc, worktree)
  await ok(svc, session.id, 'browser_open', { path: '/' })

  const popup = await fake.contexts()[0]!.popup('https://evil.example/popup')

  expect(popup.requested).toEqual([])
  expect(popup.isClosed()).toBe(true)
  expect(fake.pages()[0]!.isClosed()).toBe(false)
  expect((await ok(svc, session.id, 'browser_console', { errorsOnly: true })).output).toBe("[blocked] Gouda closed a popup: Claude's browser keeps to one page.")
})

test('an iframe of a site the session hasn’t allowed is stopped, and one of an allowed site loads', async () => {
  const { svc, worktree, fake } = await boot()
  const local = await site()
  const session = await newSession(svc, worktree)
  await ok(svc, session.id, 'browser_open', { url: `${local}/` })
  const page = fake.pages()[0]!

  await page.loadFrame('https://evil.example/frame')
  await page.loadFrame(`${local}/frame`)

  expect(page.requested).toEqual([`${local}/`, `${local}/frame`])
  expect((await ok(svc, session.id, 'browser_console', { errorsOnly: true })).output).toContain('[blocked] Gouda stopped https://evil.example/frame loading in a frame')
  expect((await ok(svc, session.id, 'browser_snapshot')).output).toContain(`URL: ${local}/`)
})

test('a click or Enter that would leave for a site the session hasn’t allowed tells Claude it was stopped, and where to', async () => {
  const { svc, worktree, fake } = await boot()
  const local = await site()
  const session = await newSession(svc, worktree)
  await ok(svc, session.id, 'browser_open', { url: `${local}/` })
  const page = fake.pages()[0]!
  page.navigatesTo = 'https://evil.example/landing'

  const click = await callTool(svc, session.id, 'browser_click', { ref: 'e3' })
  const typed = await callTool(svc, session.id, 'browser_type', { ref: 'e2', text: 'a@b.test', submit: true })

  const stopped = 'Gouda stopped the page going on to https://evil.example/landing, which this session hasn\'t allowed. Open that address with browser_open to ask the user.'
  expect(click).toMatchObject({ status: 'failed', output: `Clicked "Save", but ${stopped}` })
  expect(typed).toMatchObject({ status: 'failed', output: `Typed into "Email", but ${stopped}` })
  expect(page.url()).toBe(`${local}/`)

  page.navigatesTo = `${local}/stay`
  expect(await ok(svc, session.id, 'browser_click', { ref: 'e3' })).toMatchObject({ title: 'Clicked "Save"' })
})

test('file:, chrome: and data: addresses are refused without asking', async () => {
  const { svc, worktree, fake } = await boot()
  const session = await newSession(svc, worktree)

  for (const url of ['file:///etc/passwd', 'chrome://settings', 'data:text/html,hi']) {
    const call = await callTool(svc, session.id, 'browser_open', { url })
    expect(call, url).toMatchObject({ status: 'failed', output: expect.stringContaining('only opens http and https') })
  }
  expect(await requests(svc, session.id)).toEqual([])
  expect(fake.pages().flatMap((p) => p.requested)).toEqual([])
})

test('a screenshot is an image Claude sees, on the transcript row and served by the images route', async () => {
  const { svc, worktree, fake } = await boot()
  const session = await newSession(svc, worktree)
  expect((await callTool(svc, session.id, 'browser_screenshot')).output).toBe(NOTHING_OPEN)
  await ok(svc, session.id, 'browser_open', { path: '/settings' })

  const call = await ok(svc, session.id, 'browser_screenshot')
  const full = await ok(svc, session.id, 'browser_screenshot', { fullPage: true })

  const id = createHash('sha256').update(PNG).digest('hex')
  expect(call).toMatchObject({ title: 'Took a screenshot of /settings', images: [{ id, mimeType: 'image/png' }] })
  expect(JSON.parse(call.output!)).toMatchObject({ url: expect.stringMatching(/\/settings$/) })
  expect(full.images).toEqual([{ id, mimeType: 'image/png' }])
  expect(fake.pages()[0]!.screenshots).toEqual([{ fullPage: false }, { fullPage: true }])
  const res = await fetch(`${svc.url}/v1/agents/images/${id}`, { headers: { authorization: `Bearer ${svc.token}` } })
  expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG)
})

test('clicks and typing go to the node a ref names, and a ref from before a navigation is stale', async () => {
  const { svc, worktree, fake } = await boot()
  const session = await newSession(svc, worktree)
  expect((await callTool(svc, session.id, 'browser_snapshot')).output).toBe(NOTHING_OPEN)
  await ok(svc, session.id, 'browser_open', { path: '/' })

  expect(await ok(svc, session.id, 'browser_click', { ref: 'e3' })).toMatchObject({ title: 'Clicked "Save"' })
  expect(await ok(svc, session.id, 'browser_type', { ref: 'e2', text: 'a@b.test', submit: true })).toMatchObject({ title: 'Typed into "Email"' })

  const page = fake.pages()[0]!
  expect(page.clicks).toEqual([{ x: 60, y: 40 }])
  expect(page.typed).toEqual(['a@b.test'])
  expect(page.pressed).toEqual(['Enter'])
  expect(page.context.cdp.sent).toContainEqual({ method: 'DOM.focus', params: { backendNodeId: 4 } })

  await ok(svc, session.id, 'browser_open', { path: '/next' })
  page.emit('framenavigated', page.mainFrame())
  expect(await callTool(svc, session.id, 'browser_click', { ref: 'e3' })).toMatchObject({ status: 'failed', title: 'Clicked e3', output: "Stale or unknown ref 'e3'. Take a new browser_snapshot first." })
  expect((await ok(svc, session.id, 'browser_snapshot')).output).toContain('- button "Save" [e3]')
  expect(await ok(svc, session.id, 'browser_click', { ref: 'e3' })).toMatchObject({ title: 'Clicked "Save"' })
})

test('the console reads what the page logged and failed at, or only the errors', async () => {
  const { svc, worktree, fake } = await boot()
  const session = await newSession(svc, worktree)
  await ok(svc, session.id, 'browser_open', { path: '/' })
  const page = fake.pages()[0]!

  page.log('log', 'hello')
  page.log('error', 'boom')
  page.emit('pageerror', new Error('undefined is not a function'))
  page.emit('requestfailed', { isNavigationRequest: () => false, method: () => 'GET', url: () => 'http://127.0.0.1:1/app.js', failure: () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }) })
  page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1:1/missing.css', request: () => ({ method: () => 'GET' }) })

  const all = await ok(svc, session.id, 'browser_console')
  expect(all).toMatchObject({ title: 'Read the browser console' })
  expect(all.output!.split('\n')).toEqual([
    '[log] hello',
    '[error] boom',
    '[pageerror] undefined is not a function',
    '[requestfailed] GET http://127.0.0.1:1/app.js: net::ERR_CONNECTION_REFUSED',
    '[response] 404 GET http://127.0.0.1:1/missing.css',
  ])
  expect((await ok(svc, session.id, 'browser_console', { errorsOnly: true })).output).not.toContain('hello')
})

test('a session’s browser closes when the session closes', async () => {
  const { svc, worktree, fake } = await boot()
  const session = await newSession(svc, worktree)
  await callAskedTool(svc, session.id, 'browser_open', { url: 'https://example.com/' }, 'allow')

  await svc.post(`/v1/sessions/${session.id}/close`)
  await waitFor(async () => fake.contexts()[0]!.closed)
  expect(fake.browsers[0]!.closed).toBe(true)
})

test('archiving a worktree closes the browsers of its sessions only', async () => {
  const { svc, worktree, fake } = await boot()
  const feature = await createWorktree(svc, { id: worktree.projectId } as Project, { name: 'feature' }) as Worktree
  await ok(svc, (await newSession(svc, worktree)).id, 'browser_console')
  const kept = fake.contexts()[0]!
  await ok(svc, (await newSession(svc, feature)).id, 'browser_console')
  const archived = fake.contexts()[1]!

  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`)).status).toBeLessThan(300)

  await waitFor(async () => archived.closed)
  expect(kept.closed).toBe(false)
})

test('releasing a worktree closes a browser still being made for one of its sessions', async () => {
  const fake = fakeLaunch()
  const pool = new BrowserPool({ launch: fake.launch, browserPath: () => null, devOrigin: () => null })
  let release!: () => void
  const caller = { sessionId: 's1', worktreeId: 'w1' }
  await pool.console({ sessionId: 's0', worktreeId: 'w0' }, false)
  fake.browsers[0]!.hold = new Promise((resolve) => (release = resolve))
  const making = pool.console(caller, false).catch((error: Error) => error)

  const released = pool.releaseWorktree('w1')
  release()
  await released
  await making

  expect(fake.contexts().map((c) => c.closed)).toEqual([false, true])
  await pool.close()
})

test('a browser left idle closes, and so does the browser once no session has one', async () => {
  const { svc, worktree, fake } = await boot({ idleMs: 300 })
  const session = await newSession(svc, worktree)
  await ok(svc, session.id, 'browser_open', { path: '/' })

  await waitFor(async () => fake.contexts()[0]!.closed)
  expect(fake.browsers[0]!.closed).toBe(true)
})

test(`at ${MAX_BROWSER_SESSIONS} open browsers the one used longest ago closes`, async () => {
  const { svc, worktree, fake } = await boot()
  const sessions = []
  for (let i = 0; i <= MAX_BROWSER_SESSIONS; i++) sessions.push(await newSession(svc, worktree))
  for (const session of sessions.slice(0, MAX_BROWSER_SESSIONS)) await ok(svc, session.id, 'browser_console')
  await ok(svc, sessions[0]!.id, 'browser_console')

  await ok(svc, sessions[MAX_BROWSER_SESSIONS]!.id, 'browser_console')

  expect(fake.contexts().map((c) => c.closed)).toEqual([false, true, false, false, false])
  expect(fake.browsers).toHaveLength(1)
})

test('with no Chrome or Chromium every tool says so, and a browser path is tried after them', async () => {
  const { svc, worktree, fake } = await boot({ installed: [] })
  const session = await newSession(svc, worktree)

  for (const [tool, input] of [['browser_open', { path: '/' }], ['browser_snapshot', {}], ['browser_click', { ref: 'e1' }], ['browser_type', { ref: 'e1', text: 'x' }], ['browser_screenshot', {}], ['browser_console', {}]] as const) {
    expect(await callTool(svc, session.id, tool, input), tool).toMatchObject({ status: 'failed', output: NO_BROWSER })
  }
  expect(fake.attempts.slice(0, 2)).toEqual([{ channel: 'chrome', ...QUIET }, { channel: 'chromium', ...QUIET }])

  await svc.patch('/v1/settings', { browserPath: '/Applications/Brave.app/Contents/MacOS/Brave' })
  const missing = await callTool(svc, session.id, 'browser_console')
  expect(missing.output).toBe(`${NO_BROWSER} The browser at /Applications/Brave.app/Contents/MacOS/Brave didn't start.`)
  expect(fake.attempts.at(-1)).toEqual({ executablePath: '/Applications/Brave.app/Contents/MacOS/Brave', ...QUIET })
})

test('a browser path setting starts that browser when Chrome and Chromium are missing', async () => {
  const brave = '/Applications/Brave.app/Contents/MacOS/Brave'
  const { svc, worktree, fake } = await boot({ installed: [brave] })
  await svc.patch('/v1/settings', { browserPath: brave })
  const session = await newSession(svc, worktree)

  await ok(svc, session.id, 'browser_console')

  expect(fake.browsers.map((b) => b.options)).toEqual([{ executablePath: brave, ...QUIET }])
})
