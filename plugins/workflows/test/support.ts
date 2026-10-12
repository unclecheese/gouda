import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ContextSection } from '@gouda/plugin-agents/server/context.ts'
import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { bootWithAgents, primaryWorktree } from '@gouda/plugin-agents/test/support.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { KeepAwakeSpawn } from '@gouda/server/keep-awake.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { StepKindContribution, WorkflowRunDetail, WorkflowStepStatus, WorkflowValue } from '../src/contract.ts'
import { workflowsPlugin, type WorkflowsPlugin, type WorkflowsPluginOptions } from '../src/server/plugin.ts'

const running: TestService[] = []
const folders: string[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((svc) => svc.close()))
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

export const tempFolder = (prefix: string): string => {
  const folder = mkdtempSync(join(tmpdir(), prefix))
  folders.push(folder)
  return folder
}

type ScriptedConfig = { say?: string; fail?: string; failFirst?: boolean; rail?: string; hang?: boolean; delayMs?: number }

/**
 * A kind that does what its `with` says: answer `say`, fail with `fail`, fail only its first attempt,
 * stop at a limit with `rail`, wait `delayMs` first, or hang until it is aborted. With `hangs` off, a
 * step that would hang answers instead. It logs each start, with the upstream outputs it saw, and each
 * abort, and says what it is working on.
 */
export function scriptedKind(log: string[], hangs = true): StepKindContribution {
  const attempts = new Map<string, number>()
  return {
    describe: {
      label: 'Scripted',
      description: 'Does what its with table says.',
      icon: 'check',
      fields: [
        { id: 'say', label: 'Say', type: 'text' },
        { id: 'fail', label: 'Fail', type: 'text' },
        { id: 'failFirst', label: 'Fail first', type: 'boolean' },
        { id: 'rail', label: 'Rail', type: 'text' },
        { id: 'hang', label: 'Hang', type: 'boolean' },
        { id: 'delayMs', label: 'Delay', type: 'number', min: 0, max: 1000 },
      ],
      output: { description: 'What it said.' },
    },
    handler: async (ctx) => {
      const config = ctx.def.with as ScriptedConfig
      const key = `${ctx.run.id}:${ctx.step.stepId}`
      const attempt = (attempts.get(key) ?? 0) + 1
      attempts.set(key, attempt)
      log.push(`start ${ctx.step.stepId}${ctx.upstream.length ? ` after ${ctx.upstream.map((u) => `${u.id}=${u.output}`).join(',')}` : ''}`)
      ctx.emit({ at: Date.now(), event: { type: 'progress', text: `working on ${ctx.step.stepId}` } })
      if (config.hang && hangs) {
        await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }))
        log.push(`aborted ${ctx.step.stepId}`)
        return { status: 'cancelled', error: 'Step cancelled.' }
      }
      await new Promise((resolve) => setTimeout(resolve, config.delayMs ?? 0))
      if (config.fail) return { status: 'failed', error: config.fail }
      if (config.rail) return { status: 'safety-rail', error: config.rail }
      if (config.failFirst && attempt === 1) return { status: 'failed', error: 'first try' }
      return { status: 'done', result: config.say ?? '' }
    },
  }
}

/** A `test:scripted` step, with `extra` lines such as `after = []` before its `with` table. */
export const scripted = (id: string, settings: string, extra = '') => `
[[steps]]
id = "${id}"
name = "Step ${id}"
kind = "test:scripted"
${extra}
[steps.with]
${settings}
`

/** A workflow file's text: the header, then the steps. */
export const flow = (name: string, steps: string) => `format_version = 1\nname = "${name}"\n${steps}`

export const TERMINAL = new Set(['done', 'failed', 'cancelled', 'safety-rail', 'completed-with-failures'])

export const statuses = (run: WorkflowRunDetail): [string, WorkflowStepStatus][] => run.steps.map((s) => [s.stepId, s.status])

export type BootOptions = {
  dataDir?: string
  home?: string
  /** Whether a scripted step told to hang waits for its abort. */
  hangs?: boolean
  /** Runs the steps that ask Claude against the fake agent. */
  agents?: boolean
  /** What the fake agent's sessions are told about the worktree. */
  sections?: ContextSection[]
  /** The fake agent's environment, such as FAKE_AGENT_USAGE. */
  agentEnv?: Record<string, string>
  /** How long the fake agent's sessions sit idle before their Claude stops. */
  idleMs?: number
  /** More of the workflows plugin's options. `agents` stands in for the agents plugin when `agents` above is off. */
  options?: Omit<WorkflowsPluginOptions, 'home'>
  /** Registers more kinds, and returns plugins to boot before the workflows plugin, given the agents plugin when `agents` is on. */
  plugins?(workflows: WorkflowsPlugin, agents?: AgentsPlugin): ServerPlugin[]
  /** Stands in for spawning `caffeinate`. */
  keepAwake?: KeepAwakeSpawn
}

/**
 * A service with the workflows plugin, a `test:scripted` kind, a temp home folder for the user layer
 * and a project whose primary worktree is `worktree`. The helpers it returns act on that worktree.
 */
export async function boot(options: BootOptions = {}) {
  const home = options.home ?? tempFolder('gouda-home-')
  const log: string[] = []
  const make = (agents?: AgentsPlugin) => {
    const workflows = workflowsPlugin({ ...options.options, home, agents: agents ?? options.options?.agents })
    workflows.register('test:scripted', scriptedKind(log, options.hangs))
    return [...(options.plugins?.(workflows, agents) ?? []), workflows]
  }
  let svc: TestService
  let agentState: string | undefined
  if (options.agents) {
    const booted = await bootWithAgents({ dataDir: options.dataDir, sections: options.sections, agentEnv: options.agentEnv, idleMs: options.idleMs, keepAwake: options.keepAwake, plugins: (agents) => make(agents) })
    svc = booted.svc
    agentState = booted.agentState
  } else {
    svc = await bootService({ plugins: make(), keepAwake: options.keepAwake, ...(options.dataDir ? { dataDir: options.dataDir } : {}) })
  }
  running.push(svc)
  const worktree = await primaryWorktree(svc)
  return { svc, home, log, worktree, agentState: agentState!, ...runHelpers(svc, worktree) }
}

/** The calls a test makes on a service's runs, with `worktree` the one workflows are written to and started on. */
export function runHelpers(svc: TestService, worktree: Worktree) {
  const read = async (runId: string) => (await svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
  const until = (runId: string, ready: (run: WorkflowRunDetail) => boolean) =>
    waitFor(async () => {
      const run = await read(runId)
      return ready(run) ? run : null
    })
  return {
    /** Writes `.gouda/workflows/<file>.toml` under `base`, the worktree's checkout unless it says otherwise, and returns its repo id. */
    write(file: string, text: string, base = worktree.path) {
      mkdirSync(join(base, '.gouda', 'workflows'), { recursive: true })
      writeFileSync(join(base, '.gouda', 'workflows', `${file}.toml`), text)
      return `repo:${file}`
    },
    async start(workflowId: string, inputs?: Record<string, WorkflowValue>, on: Worktree = worktree) {
      const res = await svc.post(`/v1/worktrees/${on.id}/workflow-runs`, { workflowId, ...(inputs ? { inputs } : {}) })
      expect(res.status).toBe(201)
      return (res.body as WorkflowRunDetail).id
    },
    read,
    until,
    settled: (runId: string) => until(runId, (run) => TERMINAL.has(run.status)),
  }
}

export const stepIs = (stepId: string, status: WorkflowStepStatus) => (run: WorkflowRunDetail) => run.steps.find((s) => s.stepId === stepId)?.status === status
export const runIs = (status: string) => (run: WorkflowRunDetail) => run.status === status
