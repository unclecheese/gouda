import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { openDatabase } from '@gouda/server/db.ts'
import { EventBus } from '@gouda/server/events.ts'
import { addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { WorktreeStore } from '@gouda/server/worktrees.ts'
import type { RunScheduleNowResult, WorkflowNotice, WorkflowRun, WorkflowScheduleHistory, WorkflowsSummary, WorkflowTriggers } from '../src/contract.ts'
import { TriggerStore, type ScheduleKey } from '../src/server/triggers/store.ts'
import { boot, scripted, tempFolder } from './support.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** Monday 12 October 2026, 08:00 UTC. */
const MONDAY_8AM = Date.UTC(2026, 9, 12, 8, 0)

/** A personal workflow that runs on `cadence`, in UTC, told the slot it's for. */
const scheduled = (cadence: string, step = 'say = "due ${inputs.due}${inputs.catch_up}"', steps = scripted('work', step)) => `format_version = 1
name = "Nightly"

[[inputs]]
name = "due"

[[inputs]]
name = "catch_up"
schema_json = '{"type":"boolean"}'
default_json = 'false'

[[triggers]]
on = "schedule"
${cadence}
timezone = "UTC"
with = { due = { event = "/schedule/dueAt" }, catch_up = { event = "/schedule/catchUp" } }
${steps}`

type SetupOptions = {
  cadence?: string
  step?: string
  dataDir?: string
  home?: string
  at?: number
  worktree?: Worktree
  /** What a `test:work` step does in its worktree's folder. */
  work?: (path: string) => void
  /** Collects every workflow notice from the moment the service starts. */
  notices?: WorkflowNotice[]
}

/**
 * A service whose clock stands still until a test moves it, with the scheduled workflow in its home
 * folder. `worktree` names the primary worktree of a project an earlier boot of the same data made.
 */
async function setup(options: SetupOptions = {}) {
  const clock = { now: options.at ?? MONDAY_8AM }
  const dataDir = options.dataDir ?? tempFolder('gouda-schedules-')
  let folderOf = (_worktreeId: string): Promise<string> => Promise.reject(new Error('not booted'))
  const booted = await boot({
    dataDir,
    home: options.home,
    options: { now: () => clock.now, scheduleTickMs: 25 },
    plugins: (workflows) => {
      workflows.register('test:work', {
        describe: { label: 'Work', description: 'Works in its worktree.', icon: 'check', fields: [], output: { description: 'Nothing.' } },
        handler: async (ctx) => {
          options.work?.(await folderOf(ctx.worktreeId))
          return { status: 'done', result: '' }
        },
      })
      const notices = options.notices
      return notices ? [{ id: 'test-notices', init: (ctx) => void ctx.events.subscribe((channel, payload) => channel === 'workflows:notice' && notices.push(payload as WorkflowNotice)) }] : []
    },
  })
  folderOf = async (worktreeId) => ((await booted.svc.get('/v1/worktrees')).body as Worktree[]).find((worktree) => worktree.id === worktreeId)!.path
  const { svc, home, write } = booted
  const worktree = options.worktree ?? booted.worktree
  write('nightly', scheduled(options.cadence ?? 'daily = "09:00"', options.step), home)
  const triggers = `/v1/worktrees/${worktree.id}/workflow-triggers`
  const listed = async () => ((await svc.get(triggers)).body as WorkflowTriggers).triggers.filter((trigger) => trigger.workflowId === 'user:nightly')
  const scheduledRuns = async () => ((await svc.get('/v1/workflow-runs?limit=50')).body as WorkflowRun[]).filter((run) => run.trigger?.on === 'schedule').reverse()
  /** Lets the scheduler tick a few times at the current time. */
  const ticks = () => new Promise((resolve) => setTimeout(resolve, 100))
  return {
    ...booted,
    worktree,
    clock,
    ticks,
    scheduledRuns,
    /** Switches the schedule, waiting when it goes on until the scheduler knows when it is next due. */
    async switch(enabled: boolean) {
      await svc.post(triggers, { workflowId: 'user:nightly', triggerId: (await listed())[0]!.triggerId, enabled })
      if (enabled) await waitFor(() => kept((store, key) => store.schedule(key)))
    },
    pause: (paused: boolean) => svc.post(`${triggers}/pause`, { paused }),
    /** Moves the clock and waits for the scheduled runs to number `count`. */
    async at(now: number, count: number) {
      clock.now = now
      return waitFor(async () => {
        const runs = await scheduledRuns()
        return runs.length >= count ? runs : null
      })
    },
    worktrees: async () => (await svc.get(`/v1/worktrees?projectId=${worktree.projectId}`)).body as Worktree[],
    dataDir,
    /** The schedule as the triggers listing has it. */
    listed: async () => (await listed())[0]!,
    /** Reads the schedule's history through its route. */
    async history() {
      const query = new URLSearchParams({ workflowId: 'user:nightly', triggerId: (await listed())[0]!.triggerId })
      return svc.get(`${triggers}/history?${query}`)
    },
    /** Asks to run the schedule now. */
    async runNow(ignoreLive?: boolean) {
      return svc.post(`${triggers}/run-now`, { workflowId: 'user:nightly', triggerId: (await listed())[0]!.triggerId, ...(ignoreLive ? { ignoreLive } : {}) })
    },
    /** The schedule's slots as its ledger keeps them, newest first. */
    slots: () => kept((store, key) => store.slots(key)),
  }

  /** Reads what the data folder keeps for the schedule. */
  async function kept<T>(read: (store: TriggerStore, key: ScheduleKey) => T): Promise<T> {
    const triggerId = (await listed())[0]!.triggerId
    const store = new TriggerStore(dataDir)
    try {
      return read(store, { projectId: worktree.projectId, workflowId: 'user:nightly', triggerId })
    } finally {
      store.close()
    }
  }
}

test('a due slot makes a worktree off the default branch, named for the slot and marked as scheduled, and starts its run there, saying why', async () => {
  const t = await setup()
  await t.write('setup', `format_version = 1\nname = "Set up"\n\n[[triggers]]\non = "worktree-created"\n${scripted('setup', 'say = "set up"')}`, t.home)
  const setupTrigger = ((await t.svc.get(`/v1/worktrees/${t.worktree.id}/workflow-triggers`)).body as WorkflowTriggers).triggers.find((trigger) => trigger.workflowId === 'user:setup')!
  await t.svc.post(`/v1/worktrees/${t.worktree.id}/workflow-triggers`, { workflowId: 'user:setup', triggerId: setupTrigger.triggerId, enabled: true })
  await t.switch(true)
  const events = await t.svc.events()

  t.clock.now = MONDAY_8AM + 59 * MINUTE
  await t.ticks()
  expect(await t.scheduledRuns()).toEqual([])

  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  const trigger = { triggerId: expect.any(String), on: 'schedule', cause: 'Scheduled: every day at 09:00', event: { schedule: { dueAt: '2026-10-12T09:00:00.000Z', catchUp: false } } }
  expect(run).toMatchObject({ workflowId: 'user:nightly', trigger })
  const detail = await t.settled(run!.id)
  expect(detail).toMatchObject({ status: 'done', inputs: { due: '2026-10-12T09:00:00.000Z' } })
  expect(detail.steps[0]!.result).toBe('due 2026-10-12T09:00:00.000Zfalse')

  const made = (await t.worktrees()).find((worktree) => worktree.id === run!.worktreeId)!
  expect(made).toMatchObject({ name: 'nightly-20261012-0900', branch: 'nightly-20261012-0900', isPrimary: false, provisioning: null })
  expect(made.origin).toMatchObject({ kind: 'schedule', workflowId: 'user:nightly', slot: '2026-10-12T09:00:00.000Z', base: 'main', branch: 'nightly-20261012-0900' })
  expect(git(t.worktree.path, 'rev-parse', made.branch)).toBe(git(t.worktree.path, 'rev-parse', 'main'))
  const notice = await events.next((m) => m.channel === 'workflows:notice' && (m.payload as WorkflowNotice).kind === 'triggered')
  expect(notice.payload).toEqual({ worktreeId: made.id, runId: run!.id, kind: 'triggered', message: 'Nightly started: Scheduled: every day at 09:00' })
  events.close()

  await t.ticks()
  expect(await t.scheduledRuns()).toHaveLength(1)
  expect((await t.svc.get(`/v1/worktrees/${made.id}/workflow-runs`)).body).toHaveLength(1)

  const [, second] = await t.at(MONDAY_8AM + DAY + HOUR, 2)
  expect(second!.trigger!.event).toEqual({ schedule: { dueAt: '2026-10-13T09:00:00.000Z', catchUp: false } })
  expect((await t.worktrees()).find((worktree) => worktree.id === second!.worktreeId)!.name).toBe('nightly-20261013-0900')
})

test('a scheduled worktree is cut from origin’s default branch, fetched first, and takes the next free name', async () => {
  const t = await setup()
  const origin = tempFolder('gouda-origin-')
  git(origin, 'init', '-q', '--bare', '-b', 'main')
  git(t.worktree.path, 'remote', 'add', 'origin', origin)
  git(t.worktree.path, 'push', '-q', 'origin', 'main')
  const theirs = join(tempFolder('gouda-clone-'), 'clone')
  git(origin, 'clone', '-q', origin, theirs)
  git(theirs, '-c', 'user.email=them@example.com', '-c', 'user.name=Them', 'commit', '-q', '--allow-empty', '-m', 'theirs')
  git(theirs, 'push', '-q', 'origin', 'main')
  git(t.worktree.path, 'branch', 'nightly-20261012-0900')
  await t.switch(true)

  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  const made = (await t.worktrees()).find((worktree) => worktree.id === run!.worktreeId)!
  expect(made).toMatchObject({ branch: 'nightly-20261012-0900-2', origin: { base: 'origin/main' } })
  expect(git(t.worktree.path, 'log', '-1', '--format=%s', made.branch)).toBe('theirs')
})

test('a scheduled worktree is cut from the base remote’s default branch, not a stale fork’s', async () => {
  const t = await setup()
  const [origin, upstream] = [tempFolder('gouda-origin-'), tempFolder('gouda-upstream-')]
  for (const bare of [origin, upstream]) git(bare, 'init', '-q', '--bare', '-b', 'main')
  git(t.worktree.path, 'remote', 'add', 'origin', origin)
  git(t.worktree.path, 'remote', 'add', 'upstream', upstream)
  git(t.worktree.path, 'push', '-q', 'origin', 'main')
  git(t.worktree.path, 'push', '-q', 'upstream', 'main')
  const theirs = join(tempFolder('gouda-clone-'), 'clone')
  git(upstream, 'clone', '-q', upstream, theirs)
  git(theirs, '-c', 'user.email=them@example.com', '-c', 'user.name=Them', 'commit', '-q', '--allow-empty', '-m', 'upstream')
  git(theirs, 'push', '-q', 'origin', 'main')
  expect((await t.svc.patch(`/v1/projects/${t.worktree.projectId}`, { baseRemote: 'upstream' })).status).toBe(200)
  await t.switch(true)

  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  const made = (await t.worktrees()).find((worktree) => worktree.id === run!.worktreeId)!
  expect(made).toMatchObject({ origin: { base: 'upstream/main' } })
  expect(git(t.worktree.path, 'log', '-1', '--format=%s', made.branch)).toBe('upstream')
})

test('each slot runs at most once, across a restart on the same data', async () => {
  const first = await setup()
  await first.switch(true)
  const [run] = await first.at(MONDAY_8AM + HOUR, 1)
  await first.settled(run!.id)
  await first.svc.close()

  const second = await setup({ dataDir: first.dataDir, home: first.home, worktree: first.worktree, at: MONDAY_8AM + HOUR + MINUTE })
  await second.ticks()
  expect((await second.scheduledRuns()).map((each) => each.id)).toEqual([run!.id])
  const [, next] = await second.at(MONDAY_8AM + DAY + HOUR, 2)
  expect(next!.trigger!.event).toEqual({ schedule: { dueAt: '2026-10-13T09:00:00.000Z', catchUp: false } })
})

test('slots missed while Gouda was closed catch up once, as the most recent of them, then the schedule resumes from now', async () => {
  const first = await setup()
  await first.switch(true)
    await first.svc.close()

  const thursday = MONDAY_8AM + 3 * DAY + 2 * HOUR
  const second = await setup({ dataDir: first.dataDir, home: first.home, worktree: first.worktree, at: thursday })
  const [caughtUp] = await second.at(thursday, 1)
  expect(caughtUp!.trigger!.event).toEqual({ schedule: { dueAt: '2026-10-15T09:00:00.000Z', catchUp: true } })
  expect((await second.settled(caughtUp!.id)).steps[0]!.result).toBe('due 2026-10-15T09:00:00.000Ztrue')
  expect((await second.worktrees()).find((worktree) => worktree.id === caughtUp!.worktreeId)!.name).toBe('nightly-20261015-0900')

  second.clock.now = thursday + HOUR
  await second.ticks()
  expect(await second.scheduledRuns()).toHaveLength(1)
  const [, friday] = await second.at(MONDAY_8AM + 4 * DAY + HOUR, 2)
  expect(friday!.trigger!.event).toEqual({ schedule: { dueAt: '2026-10-16T09:00:00.000Z', catchUp: false } })
})

test('every counts from when the schedule was switched on', async () => {
  const t = await setup({ cadence: 'every = "30m"', at: MONDAY_8AM + 7 * MINUTE })
  await t.switch(true)
  t.clock.now = MONDAY_8AM + 36 * MINUTE
  await t.ticks()
  expect(await t.scheduledRuns()).toEqual([])
  const [run] = await t.at(MONDAY_8AM + 37 * MINUTE, 1)
  expect(run!.trigger).toMatchObject({ cause: 'Scheduled: every 30 minutes', event: { schedule: { dueAt: '2026-10-12T08:37:00.000Z' } } })
})

test('a slot that comes due while the last scheduled run is still going is skipped, recorded and told', async () => {
  const t = await setup({ cadence: 'every = "15m"', step: 'hang = true' })
  await t.switch(true)
  const [run] = await t.at(MONDAY_8AM + 15 * MINUTE, 1)
  await t.until(run!.id, (detail) => detail.steps[0]!.status === 'running')
  const events = await t.svc.events()

  t.clock.now = MONDAY_8AM + 30 * MINUTE
  const notice = await events.next((m) => m.channel === 'workflows:notice')
  events.close()
  expect(notice.payload).toEqual({ worktreeId: t.worktree.id, workflowId: 'user:nightly', kind: 'trigger-skipped', message: 'Nightly wasn’t started: the last scheduled run is still going.' })
  await t.ticks()
  expect(await t.scheduledRuns()).toHaveLength(1)
  expect(await t.slots()).toMatchObject([
    { subject: '2026-10-12T08:30:00.000Z', outcome: 'skipped', runId: null, reason: 'the last scheduled run is still going.' },
    { subject: '2026-10-12T08:15:00.000Z', outcome: 'started', runId: run!.id, reason: null },
  ])

  await t.svc.post(`/v1/workflow-runs/${run!.id}/cancel`)
  await t.settled(run!.id)
  const [, next] = await t.at(MONDAY_8AM + 45 * MINUTE, 2)
  expect(next!.trigger!.event).toEqual({ schedule: { dueAt: '2026-10-12T08:45:00.000Z', catchUp: false } })
})

test('a schedule whose inputs can’t be filled is recorded as couldn’t run and told once for its slot, making no worktree', async () => {
  const t = await setup()
  t.write('nightly', scheduled('daily = "09:00"').replace(`schema_json = '{"type":"boolean"}'\ndefault_json = 'false'`, 'default = "no"'), t.home)
  await t.switch(true)
  const before = await t.worktrees()
  const events = await t.svc.events()

  t.clock.now = MONDAY_8AM + HOUR
  await waitFor(async () => events.received.some((m) => m.channel === 'workflows:notice'))
  await t.ticks()
  const notices = events.received.filter((m) => m.channel === 'workflows:notice').map((m) => m.payload)
  events.close()
  expect(notices).toEqual([{ worktreeId: t.worktree.id, workflowId: 'user:nightly', kind: 'trigger-skipped', message: expect.stringMatching(/^Nightly wasn’t started: input 'catch_up' /) }])
  expect(await t.scheduledRuns()).toEqual([])
  expect(await t.worktrees()).toEqual(before)
  expect(await t.slots()).toMatchObject([{ subject: '2026-10-12T09:00:00.000Z', outcome: 'couldnt-run', runId: null }])
})

test('pausing the project or switching the schedule off stops it, and the slots it was off for aren’t owed after', async () => {
  const t = await setup()
  await t.switch(true)
  await t.ticks()

  await t.pause(true)
  t.clock.now = MONDAY_8AM + 2 * HOUR
  await t.ticks()
  await t.pause(false)
  await t.ticks()
  expect(await t.scheduledRuns()).toEqual([])

  await t.switch(false)
  t.clock.now = MONDAY_8AM + DAY + 2 * HOUR
  await t.ticks()
  await t.switch(true)
  await t.ticks()
  expect(await t.scheduledRuns()).toEqual([])

  const [run] = await t.at(MONDAY_8AM + 2 * DAY + HOUR, 1)
  expect(run!.trigger!.event).toEqual({ schedule: { dueAt: '2026-10-14T09:00:00.000Z', catchUp: false } })
})

test('the ledger keeps a schedule’s last 20 slots', async () => {
  const t = await setup({ cadence: 'every = "15m"', step: 'hang = true' })
  await t.switch(true)
  const [run] = await t.at(MONDAY_8AM + 15 * MINUTE, 1)
  await t.until(run!.id, (detail) => detail.steps[0]!.status === 'running')
  const events = await t.svc.events()
  for (let slot = 2; slot <= 22; slot++) {
    t.clock.now = MONDAY_8AM + slot * 15 * MINUTE
    await events.next((m) => m.channel === 'workflows:notice')
  }
  events.close()
  const slots = await t.slots()
  expect(slots).toHaveLength(20)
  expect(slots.at(-1)!.subject).toBe(new Date(MONDAY_8AM + 3 * 15 * MINUTE).toISOString())
})

test('the triggers listing says a schedule’s cadence and zone, when it next runs while it’s on, and its last slot', async () => {
  const t = await setup()
  expect((await t.listed()).schedule).toEqual({ cadence: 'Every day at 09:00', timezone: 'UTC', nextDueAt: null, last: null, anchorAt: null, onDefaultBranch: true, defaultBranch: 'main' })

  await t.switch(true)
  expect((await t.listed()).schedule).toMatchObject({ nextDueAt: MONDAY_8AM + HOUR, last: null })

  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  await t.settled(run!.id)
  expect((await t.listed()).schedule).toMatchObject({
    nextDueAt: MONDAY_8AM + DAY + HOUR,
    last: { subject: '2026-10-12T09:00:00.000Z', outcome: 'started', runId: run!.id, reason: null },
  })

  await t.pause(true)
  expect((await t.listed()).schedule).toMatchObject({ nextDueAt: null, last: { runId: run!.id } })
  await t.pause(false)
  await t.switch(false)
  expect((await t.listed()).schedule!.nextDueAt).toBeNull()
})

test('the summary lists live runs and the schedule that runs next, and pausing from it pauses every project', async () => {
  const t = await setup()
  const summary = async () => (await t.svc.get('/v1/workflows/summary')).body as WorkflowsSummary
  expect(await summary()).toEqual({ runs: [], next: null, upcoming: [], paused: 'none' })

  await t.switch(true)
  const runId = await t.start(t.write('hang', `format_version = 1\nname = "Long haul"\n${scripted('wait', 'hang = true')}`))
  await t.until(runId, (run) => run.status === 'running')
  expect(await summary()).toEqual({ runs: [{ id: runId, name: 'Long haul', worktreeId: t.worktree.id }], next: { workflow: 'Nightly', at: MONDAY_8AM + HOUR }, upcoming: [{ workflow: 'Nightly', projectId: t.worktree.projectId, at: MONDAY_8AM + HOUR }], paused: 'none' })

  const other = await addProject(t.svc, await initRepo())
  await t.pause(true)
  expect(await summary()).toMatchObject({ next: null, upcoming: [], paused: 'some' })

  const paused = await t.svc.post('/v1/workflow-triggers/pause', { paused: true })
  expect(paused.body).toMatchObject({ next: null, paused: 'all' })
  const otherWorktree = ((await t.svc.get(`/v1/worktrees?projectId=${other.id}`)).body as Worktree[])[0]!
  expect(((await t.svc.get(`/v1/worktrees/${otherWorktree.id}/workflow-triggers`)).body as WorkflowTriggers).paused).toBe(true)

  expect((await t.svc.post('/v1/workflow-triggers/pause', { paused: false })).body).toMatchObject({ next: { workflow: 'Nightly' }, paused: 'none' })
  expect((await t.svc.post('/v1/workflow-triggers/pause', {})).status).toBe(400)
})

test('a schedule’s history lists its slots, newest first, with the worktree each started run is in', async () => {
  const t = await setup({ cadence: 'every = "15m"', step: 'hang = true' })
  await t.switch(true)
  const [run] = await t.at(MONDAY_8AM + 15 * MINUTE, 1)
  await t.until(run!.id, (detail) => detail.steps[0]!.status === 'running')
  t.clock.now = MONDAY_8AM + 30 * MINUTE
  await waitFor(async () => (await t.slots()).length === 2)

  const res = await t.history()
  expect(res.status).toBe(200)
  expect((res.body as WorkflowScheduleHistory).slots).toMatchObject([
    { subject: '2026-10-12T08:30:00.000Z', outcome: 'skipped', runId: null, worktreeId: null, reason: 'the last scheduled run is still going.' },
    { subject: '2026-10-12T08:15:00.000Z', outcome: 'started', runId: run!.id, worktreeId: run!.worktreeId, reason: null },
  ])

  const unknown = await t.svc.get(`/v1/worktrees/${t.worktree.id}/workflow-triggers/history?workflowId=user:nightly&triggerId=nope`)
  expect(unknown.status).toBe(404)
  await t.svc.post(`/v1/workflow-runs/${run!.id}/cancel`)
  await t.settled(run!.id)
})

test('Run now runs a schedule straight away, asking first while its last run is still going', async () => {
  const t = await setup({ step: 'hang = true' })
  const res = await t.runNow()
  expect(res.status).toBe(202)
  const { subject } = res.body as RunScheduleNowResult
  expect(subject).toMatch(/^manual:[0-9a-f-]{36}$/)
  const [run] = await t.at(MONDAY_8AM, 1)
  expect(run!.trigger).toMatchObject({ on: 'schedule', cause: 'Run now', event: { schedule: { dueAt: '2026-10-12T08:00:00.000Z', catchUp: false } } })
  await t.until(run!.id, (detail) => detail.steps[0]!.status === 'running')
  expect(await t.slots()).toMatchObject([{ subject, outcome: 'started', runId: run!.id }])

  const refused = await t.runNow()
  expect(refused.status).toBe(409)
  expect(refused.body).toMatchObject({ error: 'schedule_running', message: 'The last scheduled run is still going.' })
  expect(await t.slots()).toHaveLength(1)

  const confirmed = await t.runNow(true)
  expect(confirmed.status).toBe(202)
  const [, second] = await t.at(MONDAY_8AM, 2)
  expect(second!.id).not.toBe(run!.id)
  expect(await t.slots()).toMatchObject([{ subject: (confirmed.body as RunScheduleNowResult).subject, outcome: 'started' }, { subject }])

  const unknown = await t.svc.post(`/v1/worktrees/${t.worktree.id}/workflow-triggers/run-now`, { workflowId: 'user:nightly', triggerId: 'nope' })
  expect(unknown.status).toBe(404)
  const invalid = await t.svc.post(`/v1/worktrees/${t.worktree.id}/workflow-triggers/run-now`, {})
  expect(invalid.status).toBe(400)
  for (const each of [run!, second!]) await t.svc.post(`/v1/workflow-runs/${each.id}/cancel`)
})

test('a scheduled run that finishes done with nothing to show archives its worktree and deletes its branch', async () => {
  const t = await setup()
  await t.switch(true)
  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  expect(await t.settled(run!.id)).toMatchObject({ status: 'done' })
  const made = await waitFor(async () => (await t.worktrees()).find((worktree) => worktree.id === run!.worktreeId && worktree.archivedAt != null))
  expect(existsSync(made.path)).toBe(false)
  expect(git(t.worktree.path, 'branch', '--list', made.branch)).toBe('')
})

test.each([
  ['uncommitted changes', { work: (path: string) => writeFileSync(join(path, 'notes.md'), 'notes\n') }],
  ['a commit', { work: (path: string) => git(path, 'commit', '-q', '--allow-empty', '-m', 'work') }],
  ['a failure', { step: 'fail = "it broke"' }],
  ['a cancel', { step: 'hang = true', cancel: true }],
])('a scheduled run that ends in %s keeps its worktree', async (_, { work, step, cancel }: { work?: (path: string) => void; step?: string; cancel?: boolean }) => {
  const t = await setup({ work, step })
  if (work) t.write('nightly', scheduled('daily = "09:00"').replace('kind = "test:scripted"', 'kind = "test:work"'), t.home)
  await t.switch(true)
  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  if (cancel) {
    await t.until(run!.id, (detail) => detail.steps[0]!.status === 'running')
    await t.svc.post(`/v1/workflow-runs/${run!.id}/cancel`)
  }
  await t.settled(run!.id)
  await t.ticks()
  const made = (await t.worktrees()).find((worktree) => worktree.id === run!.worktreeId)!
  expect(made.archivedAt).toBeNull()
  expect(existsSync(made.path)).toBe(true)
  expect(git(t.worktree.path, 'branch', '--list', made.branch)).not.toBe('')
})

/** The scheduled workflow with an `id` on its trigger, so edits that don't change the cadence keep its switch. */
const withId = (text: string) => text.replace('[[triggers]]\n', '[[triggers]]\nid = "nightly"\n')

test('a schedule runs the workflow as the default branch has committed it, whatever the primary checkout holds', async () => {
  const t = await setup()
  const id = t.write('shipit', withId(scheduled('daily = "09:00"', 'say = "committed"')))
  git(t.worktree.path, 'add', '.')
  git(t.worktree.path, 'commit', '-q', '-m', 'shipit')
  git(t.worktree.path, 'checkout', '-q', '-b', 'feature')
  t.write('shipit', withId(scheduled('daily = "09:00"', 'say = "edited"')))
  const triggers = `/v1/worktrees/${t.worktree.id}/workflow-triggers`
  const row = async () => ((await t.svc.get(triggers)).body as WorkflowTriggers).triggers.find((each) => each.workflowId === id)!
  expect((await row()).schedule).toMatchObject({ onDefaultBranch: true, defaultBranch: 'main', nextDueAt: null })
  await t.svc.post(triggers, { workflowId: id, triggerId: (await row()).triggerId, enabled: true })
  expect(await waitFor(async () => (await row()).schedule!.nextDueAt)).toBe(MONDAY_8AM + HOUR)

  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  expect(run!.workflowId).toBe(id)
  expect((await t.settled(run!.id)).steps[0]!.result).toBe('committed')
})

test('a schedule only a feature branch has is listed as not on the default branch, with no next time, and doesn’t run', async () => {
  const t = await setup()
  git(t.worktree.path, 'checkout', '-q', '-b', 'feature')
  const id = t.write('shipit', withId(scheduled('daily = "09:00"')))
  git(t.worktree.path, 'add', '.')
  git(t.worktree.path, 'commit', '-q', '-m', 'shipit')
  const triggers = `/v1/worktrees/${t.worktree.id}/workflow-triggers`
  const row = async () => ((await t.svc.get(triggers)).body as WorkflowTriggers).triggers.find((each) => each.workflowId === id)!
  const triggerId = (await row()).triggerId
  await t.svc.post(triggers, { workflowId: id, triggerId, enabled: true })
  await t.ticks()
  expect((await row()).schedule).toMatchObject({ onDefaultBranch: false, defaultBranch: 'main', nextDueAt: null })

  const notOnMain = { error: 'not_on_default_branch', message: "This schedule isn't on main yet, so it won't run." }
  const runNow = await t.svc.post(`${triggers}/run-now`, { workflowId: id, triggerId })
  expect([runNow.status, runNow.body]).toEqual([409, notOnMain])
  const history = await t.svc.get(`${triggers}/history?${new URLSearchParams({ workflowId: id, triggerId })}`)
  expect([history.status, history.body]).toEqual([409, notOnMain])
  t.clock.now = MONDAY_8AM + HOUR
  await t.ticks()
  expect(await t.scheduledRuns()).toEqual([])
})

test('a slot whose worktree fails to provision is recorded as couldn’t run and told, and the empty worktree and its branch go', async () => {
  const t = await setup()
  await t.svc.patch(`/v1/projects/${t.worktree.projectId}`, { postCreateCommand: 'exit 3' })
  await t.switch(true)
  const events = await t.svc.events()

  t.clock.now = MONDAY_8AM + HOUR
  const notice = await events.next((m) => m.channel === 'workflows:notice')
  events.close()
  const reason = 'its worktree couldn’t be made: Post-create command exited with 3.'
  expect(notice.payload).toEqual({ worktreeId: t.worktree.id, workflowId: 'user:nightly', kind: 'trigger-skipped', message: `Nightly wasn’t started: ${reason}` })
  expect(await t.slots()).toMatchObject([{ subject: '2026-10-12T09:00:00.000Z', outcome: 'couldnt-run', reason }])
  const made = await waitFor(async () => (await t.worktrees()).find((worktree) => worktree.branch === 'nightly-20261012-0900' && worktree.archivedAt != null))
  expect(existsSync(made.path)).toBe(false)
  expect(git(t.worktree.path, 'branch', '--list', 'nightly-20261012-0900')).toBe('')
  expect(await t.scheduledRuns()).toEqual([])
})

test('a slot left making its worktree when Gouda stopped is recorded as couldn’t run and told at the next start, and its empty worktree goes', async () => {
  const first = await setup()
  await first.switch(true)
  const { triggerId } = await first.listed()
  await first.svc.close()

  const subject = '2026-10-12T09:00:00.000Z'
  const path = join(tempFolder('gouda-orphan-'), 'nightly-20261012-0900')
  git(first.worktree.path, 'worktree', 'add', '-q', '-b', 'nightly-20261012-0900', path, 'main')
  const db = openDatabase(first.dataDir)
  const scheduleKey = { projectId: first.worktree.projectId, workflowId: 'user:nightly', triggerId }
  new WorktreeStore(db, new EventBus()).insert({
    projectId: first.worktree.projectId, name: 'nightly-20261012-0900', branch: 'nightly-20261012-0900', path, isPrimary: false,
    provisioning: { status: 'running', log: '' }, origin: { kind: 'schedule', workflowId: 'user:nightly', triggerId, slot: subject, base: 'main', branch: 'nightly-20261012-0900' },
  })
  db.close()
  const claims = new TriggerStore(first.dataDir)
  expect(claims.claimSlot(scheduleKey, subject, MONDAY_8AM + HOUR)).toBe(true)
  claims.close()

  const notices: WorkflowNotice[] = []
  const second = await setup({ dataDir: first.dataDir, home: first.home, worktree: first.worktree, at: MONDAY_8AM + HOUR + MINUTE, notices })
  await waitFor(async () => notices.length > 0)
  expect(notices).toEqual([{ worktreeId: first.worktree.id, workflowId: 'user:nightly', kind: 'trigger-skipped', message: 'Nightly wasn’t started: Gouda stopped before its run started.' }])
  expect((await second.slots())[0]).toMatchObject({ subject, outcome: 'couldnt-run', reason: 'Gouda stopped before its run started.' })
  await waitFor(async () => (await second.worktrees()).find((worktree) => worktree.path === path && worktree.archivedAt != null))
  expect(existsSync(path)).toBe(false)
  expect(git(first.worktree.path, 'branch', '--list', 'nightly-20261012-0900')).toBe('')
})

test('tidying a scheduled worktree deletes only the branch the schedule made, whatever its record says', async () => {
  const first = await setup()
  await first.switch(true)
  const { triggerId } = await first.listed()
  await first.svc.close()

  const subject = '2026-10-12T09:00:00.000Z'
  const path = join(tempFolder('gouda-orphan-'), 'nightly-20261012-0900')
  git(first.worktree.path, 'branch', 'keep')
  git(first.worktree.path, 'worktree', 'add', '-q', '-b', 'nightly-20261012-0900', path, 'main')
  const db = openDatabase(first.dataDir)
  new WorktreeStore(db, new EventBus()).insert({
    projectId: first.worktree.projectId, name: 'nightly-20261012-0900', branch: 'keep', path, isPrimary: false,
    provisioning: { status: 'running', log: '' }, origin: { kind: 'schedule', workflowId: 'user:nightly', triggerId, slot: subject, base: 'main', branch: 'nightly-20261012-0900' },
  })
  db.close()
  const claims = new TriggerStore(first.dataDir)
  claims.claimSlot({ projectId: first.worktree.projectId, workflowId: 'user:nightly', triggerId }, subject, MONDAY_8AM + HOUR)
  claims.close()

  const second = await setup({ dataDir: first.dataDir, home: first.home, worktree: first.worktree, at: MONDAY_8AM + HOUR + MINUTE })
  await waitFor(async () => (await second.worktrees()).find((worktree) => worktree.path === path && worktree.archivedAt != null))
  expect(git(first.worktree.path, 'branch', '--list', 'nightly-20261012-0900')).toBe('')
  expect(git(first.worktree.path, 'branch', '--list', 'keep')).not.toBe('')
})

test('a scheduled run that finishes done after its worktree’s folder went is still archived', async () => {
  const t = await setup({ work: (path) => rmSync(path, { recursive: true, force: true }) })
  t.write('nightly', scheduled('daily = "09:00"').replace('kind = "test:scripted"', 'kind = "test:work"'), t.home)
  await t.switch(true)
  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  expect(await t.settled(run!.id)).toMatchObject({ status: 'done' })
  await waitFor(async () => (await t.worktrees()).find((worktree) => worktree.id === run!.worktreeId && worktree.archivedAt != null))
})

test('when origin can’t be fetched, a slot runs from the local default branch and says so', async () => {
  const t = await setup()
  git(t.worktree.path, 'remote', 'add', 'origin', join(tempFolder('gouda-gone-'), 'missing.git'))
  await t.switch(true)
  const [run] = await t.at(MONDAY_8AM + HOUR, 1)
  const made = (await t.worktrees()).find((worktree) => worktree.id === run!.worktreeId)!
  expect(made.origin).toMatchObject({ base: 'main' })
  expect(await t.slots()).toMatchObject([{ outcome: 'started', runId: run!.id, reason: 'Couldn’t fetch origin; ran from the local main.' }])
})

test('a slot that comes due while the last scheduled run waits on a child run is skipped', async () => {
  const t = await setup({ cadence: 'every = "15m"' })
  t.write('inner', `format_version = 1\nname = "Inner"\n${scripted('wait', 'hang = true')}`, t.home)
  t.write('nightly', scheduled('every = "15m"', '', '[[steps]]\nid = "inner"\nname = "Inner"\nkind = "workflow"\nworkflow = "inner"\n'), t.home)
  await t.switch(true)
  const [run] = await t.at(MONDAY_8AM + 15 * MINUTE, 1)
  await t.until(run!.id, (detail) => detail.children.length > 0)

  t.clock.now = MONDAY_8AM + 30 * MINUTE
  await waitFor(async () => (await t.slots()).length === 2)
  expect((await t.slots())[0]).toMatchObject({ subject: '2026-10-12T08:30:00.000Z', outcome: 'skipped', reason: 'the last scheduled run is still going.' })
  await t.svc.post(`/v1/workflow-runs/${run!.id}/cancel`)
  await t.settled(run!.id)
})
