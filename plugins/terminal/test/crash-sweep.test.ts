import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import WebSocket from 'ws'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { CHILDREN_FILE } from '@gouda/server/processes.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { DevServerStatus, Terminal } from '../src/contract.ts'
import { alive, pidFile, scratchDir, serve } from './dev-server-support.ts'

const started: number[] = []
const sockets: WebSocket[] = []
let crashed: ChildProcess | null = null
let next: TestService | null = null
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate()
  if (crashed?.exitCode == null && crashed?.signalCode == null) crashed?.kill('SIGKILL')
  crashed = null
  await next?.close()
  next = null
  for (const pid of started.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL')
})

const module = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)))

/** The service in a process of its own, with the terminal plugin and a detached child it registered, so the test can SIGKILL it. */
async function crashable(dataDir: string) {
  const service = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'
    import { createService } from ${module('../../../packages/server/src/service.ts')}
    import { terminalPlugin } from ${module('../src/server/plugin.ts')}
    const service = createService({
      dataDir: ${JSON.stringify(dataDir)},
      dataKey: '0'.repeat(64),
      env: { ...process.env, SHELL: '/bin/sh' },
      childSnapshotMs: 200,
      plugins: [terminalPlugin({ shell: '/bin/sh' })],
    })
    const { port, token } = await service.listen(0)
    const child = spawn('/bin/sh', ['-c', 'sleep 1003 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
    service.ctx.processes.add(child.pid)
    child.stdout.once('data', (sleep) => console.log(JSON.stringify({ port, token, child: child.pid, sleep: Number(String(sleep)) })))
  `], { stdio: ['ignore', 'pipe', 'inherit'] })
  crashed = service
  const [line] = await once(service.stdout!, 'data') as [Buffer]
  const { port, token, child, sleep } = JSON.parse(String(line)) as { port: number; token: string; child: number; sleep: number }
  started.push(child, sleep)
  const url = `http://127.0.0.1:${port}`
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return text ? JSON.parse(text) : null
  }
  const open = async (id: string) => {
    const ws = new WebSocket(`${url.replace('http', 'ws')}/v1/terminals/${id}/stream?token=${token}`)
    sockets.push(ws)
    let output = ''
    ws.on('message', (data, binary) => {
      if (binary) output += data.toString()
    })
    await once(ws, 'open')
    return {
      type: (data: string) => ws.send(JSON.stringify({ type: 'input', data })),
      pid: (label: string) => waitFor(async () => Number(new RegExp(`${label}-(\\d+) -`).exec(output)?.[1]), 10_000),
    }
  }
  return { service, request, open, registered: [child, sleep] }
}

const mirrored = (dataDir: string): number[] => {
  const file = join(dataDir, CHILDREN_FILE)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Array<{ pid: number }>).map((e) => e.pid) : []
}

test('everything a service SIGKILLed left running is stopped when the next one starts on its data folder, leaders gone or not', async () => {
  const dataDir = scratchDir()
  const crash = await crashable(dataDir)
  const repo = await initRepo()
  const project = await crash.request('POST', '/v1/projects', { path: repo })
  const worktree = ((await crash.request('GET', `/v1/worktrees?projectId=${project.id}`)) as Worktree[])[0]!

  const grandchild = pidFile('grandchild')
  await crash.request('PATCH', `/v1/projects/${project.id}/dev-server/settings`, { command: serve(`--grandchild=${grandchild.path} --stubborn`) })
  expect(((await crash.request('POST', `/v1/worktrees/${worktree.id}/dev-server/start`)) as DevServerStatus).state).toBe('ready')
  const stubborn = await grandchild.read()
  await grandchild.up()

  const terminal = (await crash.request('POST', `/v1/worktrees/${worktree.id}/terminals`, {})) as Terminal
  const term = await crash.open(terminal.id)
  term.type('nohup sleep 1001 >/dev/null 2>&1 & echo nohup-$! -\r')
  const nohup = await term.pid('nohup')
  term.type(`(trap '' HUP; exec sleep 1002) >/dev/null 2>&1 & echo trap-$! -\r`)
  const trapped = await term.pid('trap')
  started.push(nohup, trapped)

  const leftovers = [...crash.registered, stubborn, nohup, trapped]
  await waitFor(async () => leftovers.every((pid) => mirrored(dataDir).includes(pid)), 10_000)
  crash.service.kill('SIGKILL')
  await once(crash.service, 'exit')
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(leftovers.filter(alive)).toEqual(leftovers)

  next = await bootService({ dataDir, killGraceMs: 300 })
  await waitFor(async () => !leftovers.some(alive), 2_000).catch(() => {})
  expect(leftovers.filter(alive)).toEqual([])
  expect(mirrored(dataDir)).toEqual([])
}, 30_000)
