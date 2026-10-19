import { expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { StepKindContribution, WorkflowRunDetail } from '../src/contract.ts'
import { boot as bootService, flow } from './support.ts'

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
  const held = heldKind()
  const booted = await bootService({
    plugins: (workflows) => {
      workflows.register('test:held', held.kind)
      workflows.register('test:brief', { ...held.kind, describe: { ...held.kind.describe, label: 'Brief', defaultTimeoutMs: 50 } })
      return []
    },
  })
  const write = (file: string, header: string, steps: string) => booted.write(file, flow(file, `${header}\n${steps}`))
  return { ...booted, write, held }
}

const step = (id: string, extra = '') => `
[[steps]]
id = "${id}"
name = "Step ${id}"
kind = "test:held"
${extra}
`

const statuses = (run: WorkflowRunDetail) => Object.fromEntries(run.steps.map((s) => [s.stepId, s.status]))

test('two roots run at the same time, and the step after both waits for both', async () => {
  const { held, write, start, read, settled } = await boot()
  write('diamond', '', `${step('left', 'after = []')}${step('right', 'after = []')}${step('both', 'after = ["left", "right"]')}`)

  const runId = await start('repo:diamond')
  await waitFor(async () => held.inFlight().length === 2)
  expect(held.inFlight()).toEqual(['diamond/left', 'diamond/right'])
  expect(statuses(await read(runId))).toEqual({ left: 'running', right: 'running', both: 'pending' })

  await held.release('diamond/left')
  await waitFor(async () => statuses(await read(runId)).left === 'done')
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(held.started).not.toContain('diamond/both')

  await held.release('diamond/right')
  await held.release('diamond/both')
  const run = await settled(runId)
  expect(run.status).toBe('done')
  expect(held.started.slice(0, 2).sort()).toEqual(['diamond/left', 'diamond/right'])
  expect(held.started[2]).toBe('diamond/both')
})

test('a step with no after waits on the one declared before it', async () => {
  const { held, write, start, settled } = await boot()
  write('mixed', '', `${step('a')}${step('b')}${step('c', 'after = []')}`)

  const runId = await start('repo:mixed')
  await waitFor(async () => held.inFlight().length === 2)
  expect(held.inFlight()).toEqual(['mixed/a', 'mixed/c'])
  await held.releaseAll(3)
  expect((await settled(runId)).status).toBe('done')
  expect(held.started.indexOf('mixed/b')).toBeGreaterThan(held.started.indexOf('mixed/a'))
})

test('no more than four steps run at once across the service, and the rest wait their turn not started', async () => {
  const { held, write, start, read, settled } = await boot()
  const roots = (prefix: string) => [1, 2, 3].map((n) => step(`${prefix}${n}`, 'after = []')).join('')
  write('one', '', roots('a'))
  write('two', '', roots('b'))

  const first = await start('repo:one')
  const second = await start('repo:two')
  await waitFor(async () => held.inFlight().length === 4)
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(held.inFlight()).toHaveLength(4)
  const waiting = [...(await read(first)).steps, ...(await read(second)).steps].filter((s) => s.status === 'pending')
  expect(waiting).toHaveLength(2)

  await held.releaseAll(6)
  expect((await settled(first)).status).toBe('done')
  expect((await settled(second)).status).toBe('done')
  expect(held.peak()).toBe(4)
})

test('max_concurrency holds a run to fewer slots without holding back another run', async () => {
  const { held, write, start, settled } = await boot()
  write('narrow', 'max_concurrency = 2', [1, 2, 3, 4].map((n) => step(`n${n}`, 'after = []')).join(''))
  write('other', '', step('o1', 'after = []') + step('o2', 'after = []'))

  const narrow = await start('repo:narrow')
  await waitFor(async () => held.inFlight().length === 2)
  const other = await start('repo:other')
  await waitFor(async () => held.inFlight().length === 4)
  expect(held.inFlight().filter((key) => key.startsWith('narrow/'))).toHaveLength(2)
  expect(held.inFlight().filter((key) => key.startsWith('other/'))).toHaveLength(2)

  await held.release('narrow/n1')
  await waitFor(async () => held.started.includes('narrow/n3'))
  expect(held.inFlight().filter((key) => key.startsWith('narrow/'))).toHaveLength(2)

  await held.releaseAll(5)
  expect((await settled(narrow)).status).toBe('done')
  expect((await settled(other)).status).toBe('done')
})

test('a step that outlasts its timeout_ms stops at a limit and halts the run', async () => {
  const { held, write, start, settled } = await boot()
  write('slow', '', `${step('slow', 'timeout_ms = 50')}${step('after')}`)

  const run = await settled(await start('repo:slow'))
  expect(run.status).toBe('safety-rail')
  expect(run.error).toBe("Step 'Step slow': Timed out after 50ms.")
  expect(run.steps.map((s) => [s.stepId, s.status, s.error])).toEqual([
    ['slow', 'safety-rail', 'Timed out after 50ms.'],
    ['after', 'pending', null],
  ])
  expect(held.started).not.toContain('slow/after')
})

test('a step of a kind with a default timeout stops at it, unless the step sets its own', async () => {
  const { held, write, start, settled, until } = await boot()
  const brief = (extra = '') => `[[steps]]\nid = "brief"\nname = "Brief"\nkind = "test:brief"\n${extra}\n`
  write('brief', '', brief())
  write('longer', '', brief('timeout_ms = 60000'))

  expect(await settled(await start('repo:brief'))).toMatchObject({ status: 'safety-rail', error: "Step 'Brief': Timed out after 50ms." })

  const longer = await start('repo:longer')
  await until(longer, (run) => run.steps[0]?.status === 'running')
  await new Promise((resolve) => setTimeout(resolve, 150))
  await held.release('longer/brief')
  expect((await settled(longer)).status).toBe('done')
})

test('a run that outlasts max_wall_time_ms stops at a limit, cancelling what was in flight', async () => {
  const { svc, held, write, start, read, settled } = await boot()
  write('long', 'max_wall_time_ms = 150', `${step('first')}${step('second')}${step('third')}`)
  const events = await svc.events()

  const started = await read(await start('repo:long'))
  expect(Math.abs(started.deadlineAt! - started.createdAt - 150)).toBeLessThan(50)
  await held.release('long/first')
  const run = await settled(started.id)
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
  const { held, write, start, settled } = await boot()
  write('hog', '', [1, 2, 3, 4].map((n) => step(`h${n}`, 'after = []')).join(''))
  write('starved', 'max_wall_time_ms = 100', step('s1'))

  const hog = await start('repo:hog')
  await waitFor(async () => held.inFlight().length === 4)
  const run = await settled(await start('repo:starved'))
  expect(run.status).toBe('safety-rail')
  expect(run.steps.map((s) => s.status)).toEqual(['pending'])
  expect(held.started).not.toContain('starved/s1')

  await held.releaseAll(4)
  expect((await settled(hog)).status).toBe('done')
})

test('a gate takes no slot, and a run past its deadline while it waits on one stops at a limit', async () => {
  const { held, write, start, read, settled } = await boot()
  write('hog', '', [1, 2, 3, 4].map((n) => step(`h${n}`, 'after = []')).join(''))
  write('ask', 'max_wall_time_ms = 1000', '[[steps]]\nid = "ok"\nname = "Ok?"\nkind = "gate-human"\n')

  const hog = await start('repo:hog')
  await waitFor(async () => held.inFlight().length === 4)
  const ask = await start('repo:ask')
  const gated = await waitFor(async () => {
    const run = await read(ask)
    return run.status === 'gated' ? run : null
  })
  expect(statuses(gated)).toEqual({ ok: 'waiting-gate' })

  const run = await settled(ask)
  expect(run.status).toBe('safety-rail')
  expect(run.steps.map((s) => [s.status, s.error])).toEqual([['cancelled', 'Safety rail: workflow deadline exhausted.']])

  await held.releaseAll(4)
  expect((await settled(hog)).status).toBe('done')
})
