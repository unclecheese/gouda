import { realpathSync } from 'node:fs'
import { afterEach, expect, test } from 'vitest'
import WebSocket from 'ws'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { Terminal } from '../src/contract.ts'
import { terminalPlugin } from '../src/server/plugin.ts'

let svc: TestService
const sockets: WebSocket[] = []
const started: number[] = []
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate()
  await svc?.close()
  for (const pid of started.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL')
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function setup() {
  svc = await bootService({ killGraceMs: 200, plugins: [terminalPlugin({ shell: '/bin/sh' })] })
  const repo = await initRepo()
  const project = await addProject(svc, repo)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { repo, worktree }
}

async function open(id: string) {
  const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/terminals/${id}/stream?token=${svc.token}`)
  sockets.push(ws)
  let output = ''
  let exit: number | null = null
  ws.on('message', (data, binary) => {
    if (binary) output += data.toString()
    else {
      const message = JSON.parse(String(data))
      if (message.type === 'exit') exit = message.code
    }
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return {
    ws,
    output: () => output,
    exit: () => exit,
    type: (data: string) => ws.send(JSON.stringify({ type: 'input', data })),
    until: (text: string) => waitFor(async () => output.includes(text), 10_000),
  }
}

test('a terminal runs a shell in the worktree', async () => {
  const { worktree } = await setup()
  const res = await svc.post(`/v1/worktrees/${worktree.id}/terminals`, { cols: 80, rows: 24 })
  expect(res.status).toBe(201)
  const terminal = res.body as Terminal
  expect(terminal).toMatchObject({ worktreeId: worktree.id, title: 'sh', exited: false })
  const term = await open(terminal.id)
  term.type('pwd; echo done-$((1+2))\r')
  await term.until('done-3')
  expect(term.output()).toContain(realpathSync(worktree.path))
  expect((await svc.get(`/v1/terminals?worktreeId=${worktree.id}`)).body).toEqual([terminal])
})

test('reconnecting replays the scrollback', async () => {
  const { worktree } = await setup()
  const terminal = (await svc.post(`/v1/worktrees/${worktree.id}/terminals`, {})).body as Terminal
  const first = await open(terminal.id)
  first.type('echo remember-$((40+2))\r')
  await first.until('remember-42')
  first.ws.close()
  const second = await open(terminal.id)
  await second.until('remember-42')
})

test('a worktree can have several terminals, each closable', async () => {
  const { worktree } = await setup()
  const a = (await svc.post(`/v1/worktrees/${worktree.id}/terminals`, {})).body as Terminal
  const b = (await svc.post(`/v1/worktrees/${worktree.id}/terminals`, {})).body as Terminal
  expect(a.id).not.toBe(b.id)
  const events = await svc.events()
  expect((await svc.del(`/v1/terminals/${a.id}`)).status).toBe(204)
  await events.next((m) => m.channel === 'terminals:changed')
  events.close()
  expect(((await svc.get(`/v1/terminals?worktreeId=${worktree.id}`)).body as Terminal[]).map((t) => t.id)).toEqual([b.id])
})

test('exiting the shell marks the terminal exited and tells the stream', async () => {
  const { worktree } = await setup()
  const terminal = (await svc.post(`/v1/worktrees/${worktree.id}/terminals`, {})).body as Terminal
  const term = await open(terminal.id)
  term.type('exit 3\r')
  await waitFor(async () => term.exit() === 3)
  expect((await svc.get(`/v1/terminals?worktreeId=${worktree.id}`)).body).toEqual([{ ...terminal, exited: true }])
})

test('archiving a worktree kills its terminals', async () => {
  const { worktree } = await setup()
  const project = (await svc.get('/v1/projects')).body.find((p: Project) => p.id === worktree.projectId)
  const created = await createWorktree(svc, project, { name: 'feature' })
  const terminal = (await svc.post(`/v1/worktrees/${created.id}/terminals`, {})).body as Terminal
  const term = await open(terminal.id)
  expect((await svc.post(`/v1/worktrees/${created.id}/archive`, { force: true })).status).toBe(200)
  await waitFor(async () => term.exit() !== null)
  expect((await svc.get(`/v1/terminals?worktreeId=${created.id}`)).body).toEqual([])
  expect((await svc.post(`/v1/worktrees/${created.id}/terminals`, {})).status).toBe(409)
})

/** Starts a `nohup`ed sleep and a loop that ignores SIGHUP in the terminal, returning their pids. */
async function startJobs(term: Awaited<ReturnType<typeof open>>): Promise<number[]> {
  term.type('nohup sleep 1000 >/dev/null 2>&1 & echo nohup-$! -\r')
  await waitFor(async () => /nohup-\d+ -/.test(term.output()), 10_000)
  term.type(`sh -c "trap '' HUP; while :; do sleep 1; done" >/dev/null 2>&1 & echo trap-$! -\r`)
  await waitFor(async () => /trap-\d+ -/.test(term.output()), 10_000)
  const pids = [Number(/nohup-(\d+) -/.exec(term.output())![1]), Number(/trap-(\d+) -/.exec(term.output())![1])]
  started.push(...pids)
  expect(pids.every(alive)).toBe(true)
  return pids
}

test('closing a terminal ends the jobs that outlive a hangup', async () => {
  const { worktree } = await setup()
  const terminal = (await svc.post(`/v1/worktrees/${worktree.id}/terminals`, {})).body as Terminal
  const pids = await startJobs(await open(terminal.id))

  expect((await svc.del(`/v1/terminals/${terminal.id}`)).status).toBe(204)
  await waitFor(async () => !pids.some(alive), 5_000)
})

test('archiving a worktree ends the jobs its terminals left running', async () => {
  const { worktree } = await setup()
  const project = (await svc.get('/v1/projects')).body.find((p: Project) => p.id === worktree.projectId)
  const created = await createWorktree(svc, project, { name: 'feature' })
  const terminal = (await svc.post(`/v1/worktrees/${created.id}/terminals`, {})).body as Terminal
  const pids = await startJobs(await open(terminal.id))

  expect((await svc.post(`/v1/worktrees/${created.id}/archive`, { force: true })).status).toBe(200)
  await waitFor(async () => !pids.some(alive), 5_000)
})

test('unknown terminals refuse a stream', async () => {
  await setup()
  const ws = new WebSocket(`${svc.url.replace('http', 'ws')}/v1/terminals/nope/stream?token=${svc.token}`)
  sockets.push(ws)
  const code = await new Promise<number>((resolve) => ws.on('close', (c) => resolve(c)))
  expect(code).toBe(4404)
})

test('removing a project kills the terminals in its worktrees', async () => {
  const { worktree } = await setup()
  const terminal = (await svc.post(`/v1/worktrees/${worktree.id}/terminals`, {})).body as Terminal
  const term = await open(terminal.id)
  expect((await svc.del(`/v1/projects/${worktree.projectId}`)).status).toBe(204)
  await waitFor(async () => term.exit() !== null)
  expect((await svc.get('/v1/terminals')).body).toEqual([])
})

test('a terminal whose shell ignores the hangup is stopped when the service closes', async () => {
  const { worktree } = await setup()
  const res = await svc.post(`/v1/worktrees/${worktree.id}/terminals`, { command: "trap '' HUP TERM; echo pid-$$-; sleep 600" })
  const term = await open((res.body as Terminal).id)
  await term.until('-\r')
  const leader = Number(/pid-(\d+)-/.exec(term.output())![1])
  term.ws.terminate()

  await svc.close()
  expect(() => process.kill(-leader, 0)).toThrow()
})

test('a job left in the group of a shell that exited is stopped when the service closes', async () => {
  const { worktree } = await setup()
  const res = await svc.post(`/v1/worktrees/${worktree.id}/terminals`, { command: "(trap '' HUP; exec sleep 1005) & echo job-$!-; sleep 0.5" })
  const term = await open((res.body as Terminal).id)
  await waitFor(async () => term.exit() !== null)
  const job = Number(/job-(\d+)-/.exec(term.output())![1])
  started.push(job)
  expect(alive(job)).toBe(true)

  await svc.close()
  await waitFor(async () => !alive(job), 1_000)
})

test('a terminal can run a command under a title', async () => {
  const { worktree } = await setup()
  const res = await svc.post(`/v1/worktrees/${worktree.id}/terminals`, { command: 'echo ran-$((20+1)); exit 4', title: 'docker: web' })
  expect(res.status).toBe(201)
  expect(res.body).toMatchObject({ title: 'docker: web' })
  const term = await open((res.body as Terminal).id)
  await waitFor(async () => term.exit() === 4)
  expect(term.output()).toContain('ran-21')
})
