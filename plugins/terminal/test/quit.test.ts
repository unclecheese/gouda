import { afterEach, expect, test } from 'vitest'
import { agentProcesses, alive, bootWithAgents, newSession, primaryWorktree, turn } from '@gouda/plugin-agents/test/support.ts'
import type { TestService } from '@gouda/server/testkit'
import type { DevServerStatus } from '../src/contract.ts'
import { terminalPlugin } from '../src/server/plugin.ts'
import { pidFile, serve } from './dev-server-support.ts'

let svc: TestService | null = null
const agents: number[] = []
afterEach(async () => {
  await svc?.close()
  svc = null
  for (const pid of agents.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL')
})

test('quitting with live sessions whose Claude ignores its stdin closing and SIGTERM, and a dev server, takes about one kill grace', async () => {
  const booted = await bootWithAgents({ agentEnv: { FAKE_AGENT_STUBBORN: '1' }, killGraceMs: 500, plugins: [terminalPlugin({ shell: '/bin/sh' })] })
  svc = booted.svc
  const worktree = await primaryWorktree(svc)
  const sessions = await Promise.all([1, 2, 3].map(() => newSession(svc!, worktree)))
  await Promise.all(sessions.map((session) => turn(svc!, session.id, 'echo hi')))
  const pids = agentProcesses(booted.agentState).map((p) => p.pid)
  agents.push(...pids)
  const server = pidFile('server')
  await svc.patch(`/v1/projects/${worktree.projectId}/dev-server/settings`, { command: serve(`--pidfile=${server.path}`) })
  expect(((await svc.post(`/v1/worktrees/${worktree.id}/dev-server/start`)).body as DevServerStatus).state).toBe('ready')
  const dev = await server.read()

  const started = Date.now()
  await svc.close()
  svc = null
  expect(Date.now() - started).toBeLessThan(4_000)
  expect([...pids, dev].filter(alive)).toEqual([])
}, 30_000)
