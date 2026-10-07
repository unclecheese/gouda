import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { StepKindContribution, WorkflowRunDetail } from '../src/contract.ts'
import { workflowsPlugin } from '../src/server/plugin.ts'

const running: TestService[] = []
const homes: string[] = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((svc) => svc.close()))
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** A kind whose steps run until the test lets them go, counting how many are in flight at once. */
function heldKind() {
  const held = new Map<string, () => void>()
  const started: string[] = []
  let active = 0
  let peak = 0
  const kind: StepKindContribution = {
    describe: { label: 'Held', description: 'Runs until released.', icon: 'check', fields: [], output: { description: 'Its own id.' } },
    handler: (ctx) => {
      const key = `${ctx.run.name}/${ctx.step.stepId}`
      started.push(key)
      peak = Math.max(peak, ++active)
      return new Promise((resolve) => {
        const settle = (outcome: Awaited<ReturnType<StepKindContribution['handler']>>) => {
          active--
          held.delete(key)
          resolve(outcome)
        }
        held.set(key, () => settle({ status: 'done', result: ctx.step.stepId }))
        ctx.signal.addEventListener('abort', () => settle({ status: 'cancelled' }), { once: true })
      })
    },
  }
  return {
    kind,
    started,
    peak: () => peak,
    inFlight: () => [...held.keys()].sort(),
    release: async (key: string) => (await waitFor(async () => held.get(key)))(),
    releaseAll: async (count: number) => {
      for (let done = 0; done < count;) {
        const next = await waitFor(async () => [...held.values()][0])
        next()
        done++
      }
    },
  }
}

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  const held = heldKind()
  const workflows = workflowsPlugin({ home })
  workflows.register('test:held', held.kind)
  const svc = await bootService({ plugins: [workflows] })
  running.push(svc)
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { svc, worktree, held }
}

const write = (worktree: Worktree, file: string, header: string, steps: string) => {
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), `format_version = 1\nname = "${file}"\n${header}\n${steps}`)
}

const step = (id: string, extra = '') => `
[[steps]]
id = "${id}"
name = "Step ${id}"
kind = "test:held"
${extra}
`

const start = async (svc: TestService, worktree: Worktree, workflowId: string) => {
  const res = await svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
  expect(res.status).toBe(201)
  return res.body as WorkflowRunDetail
}

const read = async (svc: TestService, runId: string) => (await svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
const statuses = (run: WorkflowRunDetail) => Object.fromEntries(run.steps.map((s) => [s.stepId, s.status]))

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'safety-rail', 'completed-with-failures'])
const settled = (svc: TestService, runId: string) =>
  waitFor(async () => {
    const run = await read(svc, runId)
    return TERMINAL.has(run.status) ? run : null
  })

test('two roots run at the same time, and the step after both waits for both', async () => {
  const { svc, worktree, held } = await boot()
  write(worktree, 'diamond', '', `${step('left', 'after = []')}${step('right', 'after = []')}${step('both', 'after = ["left", "right"]')}`)

  const runId = (await start(svc, worktree, 'repo:diamond')).id
  await waitFor(async () => held.inFlight().length === 2)
  expect(held.inFlight()).toEqual(['diamond/left', 'diamond/right'])
  expect(statuses(await read(svc, runId))).toEqual({ left: 'running', right: 'running', both: 'pending' })

  await held.release('diamond/left')
  await waitFor(async () => statuses(await read(svc, runId)).left === 'done')
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(held.started).not.toContain('diamond/both')

  await held.release('diamond/right')
  await held.release('diamond/both')
  const run = await settled(svc, runId)
  expect(run.status).toBe('done')
  expect(held.started.slice(0, 2).sort()).toEqual(['diamond/left', 'diamond/right'])
  expect(held.started[2]).toBe('diamond/both')
})

test('a step with no after waits on the one declared before it', async () => {
  const { svc, worktree, held } = await boot()
  write(worktree, 'mixed', '', `${step('a')}${step('b')}${step('c', 'after = []')}`)

  const runId = (await start(svc, worktree, 'repo:mixed')).id
  await waitFor(async () => held.inFlight().length === 2)
  expect(held.inFlight()).toEqual(['mixed/a', 'mixed/c'])
  await held.releaseAll(3)
  expect((await settled(svc, runId)).status).toBe('done')
  expect(held.started.indexOf('mixed/b')).toBeGreaterThan(held.started.indexOf('mixed/a'))
})

test('no more than four steps run at once across the service, and the rest wait their turn not started', async () => {
  const { svc, worktree, held } = await boot()
  const roots = (prefix: string) => [1, 2, 3].map((n) => step(`${prefix}${n}`, 'after = []')).join('')
  write(worktree, 'one', '', roots('a'))
  write(worktree, 'two', '', roots('b'))

  const first = (await start(svc, worktree, 'repo:one')).id
  const second = (await start(svc, worktree, 'repo:two')).id
  await waitFor(async () => held.inFlight().length === 4)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(held.inFlight()).toHaveLength(4)
  const waiting = [...(await read(svc, first)).steps, ...(await read(svc, second)).steps].filter((s) => s.status === 'pending')
  expect(waiting).toHaveLength(2)

  await held.releaseAll(6)
  expect((await settled(svc, first)).status).toBe('done')
  expect((await settled(svc, second)).status).toBe('done')
  expect(held.peak()).toBe(4)
})

test('max_concurrency holds a run to fewer slots without holding back another run', async () => {
  const { svc, worktree, held } = await boot()
  write(worktree, 'narrow', 'max_concurrency = 2', [1, 2, 3, 4].map((n) => step(`n${n}`, 'after = []')).join(''))
  write(worktree, 'other', '', step('o1', 'after = []') + step('o2', 'after = []'))

  const narrow = (await start(svc, worktree, 'repo:narrow')).id
  await waitFor(async () => held.inFlight().length === 2)
  const other = (await start(svc, worktree, 'repo:other')).id
  await waitFor(async () => held.inFlight().length === 4)
  expect(held.inFlight().filter((key) => key.startsWith('narrow/'))).toHaveLength(2)
  expect(held.inFlight().filter((key) => key.startsWith('other/'))).toHaveLength(2)

  await held.release('narrow/n1')
  await waitFor(async () => held.started.includes('narrow/n3'))
  expect(held.inFlight().filter((key) => key.startsWith('narrow/'))).toHaveLength(2)

  await held.releaseAll(5)
  expect((await settled(svc, narrow)).status).toBe('done')
  expect((await settled(svc, other)).status).toBe('done')
})

test('a step that outlasts its timeout_ms stops at a limit and halts the run', async () => {
  const { svc, worktree, held } = await boot()
  write(worktree, 'slow', '', `${step('slow', 'timeout_ms = 50')}${step('after')}`)

  const run = await settled(svc, (await start(svc, worktree, 'repo:slow')).id)
  expect(run.status).toBe('safety-rail')
  expect(run.error).toBe("Step 'Step slow': Wall-time budget exhausted after 50ms.")
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([
    ['slow', 'safety-rail', 'Wall-time budget exhausted after 50ms.'],
    ['after', 'pending', null],
  ])
  expect(held.started).not.toContain('slow/after')
})

test('a run that outlasts max_wall_time_ms stops at a limit, cancelling what was in flight', async () => {
  const { svc, worktree, held } = await boot()
  write(worktree, 'long', 'max_wall_time_ms = 150', `${step('first')}${step('second')}${step('third')}`)
  const events = await svc.events()

  const started = await start(svc, worktree, 'repo:long')
  expect(Math.abs(started.deadlineAt! - started.createdAt - 150)).toBeLessThan(50)
  await held.release('long/first')
  const run = await settled(svc, started.id)
  events.close()

  expect(run.status).toBe('safety-rail')
  expect(run.error).toBe('Safety rail: workflow deadline exhausted.')
  expect(run.steps.map((s) => [s.stepId, s.status])).toEqual([['first', 'done'], ['second', 'cancelled'], ['third', 'pending']])
  expect(run.steps[1]!.error).toBe('Safety rail: workflow deadline exhausted.')
  expect(held.started).not.toContain('long/third')
  expect(events.received.filter((m) => m.channel === 'workflows:run-changed').map((m) => (m.payload as { status: string }).status))
    .toEqual(['running', 'safety-rail'])
})

test('a run whose deadline passes while it waits for a slot stops at a limit before the step starts', async () => {
  const { svc, worktree, held } = await boot()
  write(worktree, 'hog', '', [1, 2, 3, 4].map((n) => step(`h${n}`, 'after = []')).join(''))
  write(worktree, 'starved', 'max_wall_time_ms = 100', step('s1'))

  const hog = (await start(svc, worktree, 'repo:hog')).id
  await waitFor(async () => held.inFlight().length === 4)
  const run = await settled(svc, (await start(svc, worktree, 'repo:starved')).id)
  expect(run.status).toBe('safety-rail')
  expect(run.steps.map((s) => s.status)).toEqual(['pending'])
  expect(held.started).not.toContain('starved/s1')

  await held.releaseAll(4)
  expect((await settled(svc, hog)).status).toBe('done')
})

test('a gate takes no slot, and a run past its deadline while it waits on one stops at a limit', async () => {
  const { svc, worktree, held } = await boot()
  write(worktree, 'hog', '', [1, 2, 3, 4].map((n) => step(`h${n}`, 'after = []')).join(''))
  write(worktree, 'ask', 'max_wall_time_ms = 1000', '[[steps]]\nid = "ok"\nname = "Ok?"\nkind = "gate-human"\n')

  const hog = (await start(svc, worktree, 'repo:hog')).id
  await waitFor(async () => held.inFlight().length === 4)
  const ask = (await start(svc, worktree, 'repo:ask')).id
  const gated = await waitFor(async () => {
    const run = await read(svc, ask)
    return run.status === 'gated' ? run : null
  })
  expect(statuses(gated)).toEqual({ ok: 'waiting-gate' })

  const run = await settled(svc, ask)
  expect(run.status).toBe('safety-rail')
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['cancelled', 'Safety rail: workflow deadline exhausted.']])

  await held.releaseAll(4)
  expect((await settled(svc, hog)).status).toBe('done')
})
