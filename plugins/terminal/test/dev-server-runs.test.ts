import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { QuitConcerns } from '@gouda/protocol/quit.ts'
import { bootWithAgents, callTool, newSession, primaryWorktree, promptsReceived, sessionStarts } from '@gouda/plugin-agents/test/support.ts'
import { cancelledOutcome, type StepKindContribution, type WorkflowRunDetail, type WorkflowStepStatus } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { fakeKeepAwake, waitFor } from '@gouda/server/test/helpers.ts'
import type { KeepAwakeSpawn } from '@gouda/server/keep-awake.ts'
import type { TestService } from '@gouda/server/testkit'
import type { DevServerSettings, DevServerStatus } from '../src/contract.ts'
import { terminalPlugin } from '../src/server/plugin.ts'
import { alive, closeAfter, closeNow, gone, pidFile, scratchDir, serve } from './dev-server-support.ts'

/**
 * `test:hold`: with `wait`, holds until the test lets it go or the run is cancelled, and with `failFirst`, fails its
 * first attempt.
 */
function holdKind() {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  let attempts = 0
  const kind: StepKindContribution = {
    describe: {
      label: 'Hold',
      description: 'Holds until let go.',
      icon: 'clock',
      fields: [{ id: 'wait', label: 'Wait', type: 'boolean' }, { id: 'failFirst', label: 'Fail first', type: 'boolean' }],
      output: { description: 'Nothing.' },
    },
    handler: async (ctx) => {
      const config = (ctx.def.with ?? {}) as { wait?: boolean; failFirst?: boolean }
      attempts++
      if (config.wait) {
        const aborted = new Promise<'aborted'>((resolve) => ctx.signal.addEventListener('abort', () => resolve('aborted'), { once: true }))
        if ((await Promise.race([released, aborted])) === 'aborted') return cancelledOutcome
      }
      if (config.failFirst && attempts === 1) return { status: 'failed', error: 'first try' }
      return { status: 'done', result: 'held' }
    },
  }
  return { kind, release }
}

async function boot(settings: Partial<DevServerSettings>, options: { dataDir?: string; home?: string; keepAwake?: KeepAwakeSpawn } = {}) {
  const home = options.home ?? scratchDir()
  const hold = holdKind()
  const terminal = terminalPlugin({ shell: '/bin/sh', stopGraceMs: 300 })
  const { svc, agentState } = await bootWithAgents({
    dataDir: options.dataDir,
    keepAwake: options.keepAwake,
    tools: terminal.agentTools,
    plugins: (agents) => {
      const workflows = workflowsPlugin({ home, agents })
      terminal.offerSteps(workflows)
      workflows.register('test:hold', hold.kind)
      return [terminal, workflows]
    },
  })
  closeAfter(svc)
  const worktree = ((await svc.get('/v1/worktrees')).body as Worktree[])[0] ?? (await primaryWorktree(svc))
  if (Object.keys(settings).length) expect((await svc.patch(`/v1/projects/${worktree.projectId}/dev-server/settings`, settings)).status).toBe(200)
  return { svc, agentState, worktree, home, release: hold.release, ...helpers(svc, worktree) }
}

const step = (id: string, kind: string, extra = '') => `[[steps]]\nid = "${id}"\nname = "${id}"\nkind = "${kind}"\n${extra}\n`

function helpers(svc: TestService, worktree: Worktree) {
  const read = async (runId: string) => (await svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
  const until = (runId: string, ready: (run: WorkflowRunDetail) => boolean) => waitFor(async () => {
    const run = await read(runId)
    return ready(run) ? run : null
  }, 20_000)
  return {
    read,
    until,
    async run(file: string, steps: string) {
      mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
      writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), `format_version = 1\nname = "${file}"\n${steps}`)
      const res = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: `repo:${file}` })
      expect(res.status).toBe(201)
      return (res.body as WorkflowRunDetail).id
    },
    status: async () => (await svc.get(`/v1/worktrees/${worktree.id}/dev-server`)).body as DevServerStatus,
  }
}

const runIs = (status: string) => (run: WorkflowRunDetail) => run.status === status
const stepIs = (stepId: string, status: WorkflowStepStatus) => (run: WorkflowRunDetail) => run.steps.find((s) => s.stepId === stepId)?.status === status
const starts = (received: { channel: string; payload: unknown }[]) =>
  received.filter((m) => m.channel === 'dev-server:changed' && (m.payload as DevServerStatus).state === 'starting').length

test('the step hands the URL with its path and the port on, an agent step reads them, and the run finishing stops the server', async () => {
  const grandchild = pidFile('grandchild')
  const t = await boot({ command: serve(`--grandchild=${grandchild.path}`) })
  const events = await t.svc.events()

  const runId = await t.run('dev', step('dev', 'terminal:dev-server', '[steps.with]\npath = "health"') + step('look', 'agent', 'prompt = "echo app at ${steps.dev.output}"'))
  const run = await t.until(runId, runIs('done'))

  const dev = run.steps.find((s) => s.stepId === 'dev')!
  const port = (dev.structured as { port: number }).port
  expect(dev.structured).toEqual({ url: `http://127.0.0.1:${port}/health`, port })
  expect(promptsReceived(t.agentState).map((p) => p.text.split('\n')[0])).toEqual([`echo app at {"url":"http://127.0.0.1:${port}/health","port":${port}}`])
  const said = events.received.filter((m) => m.channel === 'workflows:step-event').map((m) => (m.payload as { event: { text?: string } }).event.text)
  expect(said).toEqual([`Waiting for http://127.0.0.1:${port} to answer…`, `Ready at http://127.0.0.1:${port}`])
  events.close()
  const pid = await grandchild.read()
  await waitFor(async () => (await t.status()).state === 'stopped')
  expect(alive(pid)).toBe(false)
})

test('a run that fails keeps the server it started, a retry finds it up, and the run then finishing stops it', async () => {
  const server = pidFile('server')
  const t = await boot({ command: serve(`--pidfile=${server.path}`) })
  const events = await t.svc.events()

  const runId = await t.run('flaky', step('dev', 'terminal:dev-server') + step('check', 'test:hold', '[steps.with]\nfailFirst = true'))
  await t.until(runId, runIs('failed'))
  const pid = await server.read()
  await new Promise((r) => setTimeout(r, 300))
  expect((await t.status()).state).toBe('ready')
  expect(alive(pid)).toBe(true)

  expect((await t.svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'check' })).status).toBe(200)
  await t.until(runId, runIs('done'))
  await waitFor(async () => (await t.status()).state === 'stopped')
  expect(alive(pid)).toBe(false)
  expect(starts(events.received)).toBe(1)
  events.close()
})

test('a cancelled run stops the server it started', async () => {
  const server = pidFile('server')
  const t = await boot({ command: serve(`--pidfile=${server.path}`) })

  const runId = await t.run('held', step('dev', 'terminal:dev-server') + step('hold', 'test:hold', '[steps.with]\nwait = true'))
  await t.until(runId, stepIs('hold', 'running'))
  const pid = await server.read()
  await t.svc.post(`/v1/workflow-runs/${runId}/cancel`)
  await t.until(runId, runIs('cancelled'))
  await waitFor(async () => (await t.status()).state === 'stopped')
  expect(alive(pid)).toBe(false)
})

test('a server a person adopts, or started themselves, is kept when the run finishes', async () => {
  const t = await boot({ command: serve() })

  const adopted = await t.run('adopted', step('dev', 'terminal:dev-server') + step('hold', 'test:hold', '[steps.with]\nwait = true'))
  await t.until(adopted, stepIs('hold', 'running'))
  await t.svc.post(`/v1/worktrees/${t.worktree.id}/dev-server/adopt`)
  t.release()
  await t.until(adopted, runIs('done'))
  await new Promise((r) => setTimeout(r, 300))
  const kept = await t.status()
  expect(kept.state).toBe('ready')

  await t.svc.post(`/v1/worktrees/${t.worktree.id}/dev-server/stop`)
  const started = (await t.svc.post(`/v1/worktrees/${t.worktree.id}/dev-server/start`)).body as DevServerStatus
  await t.until(await t.run('mine', step('dev', 'terminal:dev-server')), runIs('done'))
  await new Promise((r) => setTimeout(r, 300))
  expect(await t.status()).toEqual(started)
})

test('a run’s agent restarting a person’s server leaves it theirs, so the run finishing keeps it', async () => {
  const t = await boot({ command: serve() })
  expect(((await t.svc.post(`/v1/worktrees/${t.worktree.id}/dev-server/start`)).body as DevServerStatus).state).toBe('ready')

  const runId = await t.run('agent', step('restart', 'agent', 'prompt = \'mcp:dev_server {"action":"restart"}\''))
  expect((await t.until(runId, runIs('done'))).steps[0]!.status).toBe('done')
  await new Promise((r) => setTimeout(r, 300))
  expect((await t.status()).state).toBe('ready')
})

test('asking again finds the server: a second step reads it, and a step picked back up after a restart starts it once more', async () => {
  const dataDir = scratchDir()
  const server = pidFile('server')
  const first = await boot({ command: serve(`--pidfile=${server.path}`) }, { dataDir })
  const events = await first.svc.events()
  const done = await first.until(await first.run('twice', step('a', 'terminal:dev-server') + step('b', 'terminal:dev-server')), runIs('done'))
  const { port } = done.steps[0]!.structured as { port: number }
  expect(done.steps.map((s) => s.structured)).toEqual([{ url: `http://127.0.0.1:${port}`, port }, { url: `http://127.0.0.1:${port}`, port }])
  expect(starts(events.received)).toBe(1)
  events.close()
  const stale = await server.read()

  await first.svc.patch(`/v1/projects/${first.worktree.projectId}/dev-server/settings`, { command: serve(`--busy=12 --pidfile=${server.path}`) })
  const restarted = await first.run('restarted', step('dev', 'terminal:dev-server'))
  await first.until(restarted, stepIs('dev', 'running'))
  const before = await server.read(stale)
  await waitFor(async () => (await first.status()).state === 'starting')
  await closeNow(first.svc)
  expect(await gone(before)).toBe(true)

  const second = await boot({}, { dataDir, home: first.home })
  const run = await second.until(restarted, runIs('done'))
  expect(alive(before)).toBe(false)
  expect(run.steps[0]).toMatchObject({ status: 'done', structured: { url: `http://127.0.0.1:${port}`, port } })
  expect(await gone(await server.read(before))).toBe(true)
})

test('a dev server keeps no Mac awake and is no reason not to quit', async () => {
  const keepAwake = fakeKeepAwake()
  const t = await boot({ command: serve() }, { keepAwake: keepAwake.spawn })

  expect(((await t.svc.post(`/v1/worktrees/${t.worktree.id}/dev-server/start`)).body as DevServerStatus).state).toBe('ready')
  expect(keepAwake.spawned).toEqual([])
  expect((await t.svc.get('/v1/quit-concerns')).body).toEqual({ sessions: [], runs: [], schedules: 0 } satisfies QuitConcerns)
})

test('Claude’s dev_server tool reports, starts and reads the server, and loads beside the user’s own MCP servers', async () => {
  const t = await boot({ command: serve() })
  const session = await newSession(t.svc, t.worktree)
  const call = async (input: object) => {
    const result = await callTool(t.svc, session.id, 'dev_server', input)
    expect(result.status).toBe('completed')
    return JSON.parse(result.output!) as { state: string; url: string | null; port: number | null; exitCode: number | null; error: string | null; logs: string }
  }

  expect(await call({})).toEqual({ state: 'stopped', url: null, port: null, exitCode: null, error: null, logs: '' })
  const started = await call({ action: 'start' })
  expect(started).toMatchObject({ state: 'ready', url: `http://127.0.0.1:${started.port}`, error: null })
  expect(started.logs).toContain(`booting with PORT=${started.port}`)
  expect((await call({ action: 'logs' })).logs).toContain('Local:   http://localhost:')
  const restarted = await call({ action: 'restart' })
  expect(restarted).toMatchObject({ state: 'ready', port: started.port })

  const start = sessionStarts(t.agentState).at(-1)!
  expect(start.mcpServers.map((s) => s.name)).toEqual(['gouda'])
  expect(Object.keys(start.meta?.claudeCode?.options ?? {})).not.toContain('strictMcpConfig')
  expect(Object.keys(start.meta?.claudeCode?.options ?? {})).not.toContain('settingSources')
})

test('the tool started by a workflow’s agent belongs to its run, and a project without a command says so', async () => {
  const t = await boot({ command: serve() })

  const runId = await t.run('agent', step('look', 'agent', 'prompt = \'mcp:dev_server {"action":"start"}\''))
  const run = await t.until(runId, runIs('done'))
  expect(run.steps[0]!.status).toBe('done')
  await waitFor(async () => (await t.status()).state === 'stopped')

  await t.svc.patch(`/v1/projects/${t.worktree.projectId}/dev-server/settings`, { command: '' })
  const session = await newSession(t.svc, t.worktree)
  const refused = await callTool(t.svc, session.id, 'dev_server', { action: 'start' })
  expect(refused).toMatchObject({ status: 'failed', output: expect.stringContaining('This project has no dev server command.') })
})
