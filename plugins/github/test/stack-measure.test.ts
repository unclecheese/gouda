import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { badgesPlugin } from '@gouda/plugin-badges/server/plugin.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { ProjectStacks, StackMeasureRun, StackMeasureSettings } from '../src/contract.ts'
import { measureSummary, sampleOf } from '../src/server/stack-measure.ts'
import { buildStack } from './stack-support.ts'
import { bootGitHub, widgetsProject } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

/** A project with a stack of one › two › three, #1 to #3, three checked out in a worktree, and badges to measure against. */
async function stacked() {
  const badgeHome = mkdtempSync(join(tmpdir(), 'gouda-badges-'))
  mkdirSync(join(badgeHome, '.gouda'))
  writeFileSync(join(badgeHome, '.gouda', 'badges.toml'), '[[badges]]\nid = "review"\nlabel = "Review App"\nshows = "pr"\nlink = "https://review-{pr_number}.example.com"\n')
  const badges = badgesPlugin({ home: badgeHome })
  env = await bootGitHub({ github: { stacksWatchMs: 20, badges }, plugins: [badges] })
  const { repo, project } = await widgetsProject(env.svc)
  buildStack(repo)
  await waitFor(async () => ((await env!.svc.get('/v1/github/stacks')).body as ProjectStacks)[project.id])
  const home = await createWorktree(env.svc, project, { kind: 'branch', branch: 'three' })
  return { svc: env.svc, project, home }
}

const settle = (svc: NonNullable<typeof env>['svc'], worktreeId: string) =>
  waitFor(async () => ((await svc.get(`/v1/worktrees/${worktreeId}/stack/measures`)).body as StackMeasureRun[]).find((run) => run.state !== 'running'))

test('the measure settings start empty, keep what’s saved, and refuse what Gouda can’t run', async () => {
  const { svc, project } = await stacked()
  const path = `/v1/projects/${project.id}/stack-measure`
  expect((await svc.get(path)).body).toEqual({ command: '', unit: 'ms', samples: 5, badgeId: null } satisfies StackMeasureSettings)

  const saved = { command: 'curl -s {url}', unit: 's', samples: 3, badgeId: 'b1' }
  expect((await svc.put(path, saved)).body).toEqual(saved)
  expect((await svc.get(path)).body).toEqual(saved)
  expect(await svc.put(path, { ...saved, samples: 0 })).toMatchObject({ status: 400, body: { error: 'invalid_measure' } })
  expect((await svc.get(path)).body).toEqual(saved)
})

test('each branch is measured against its pull request’s badge link, after a warm-up, and the run is kept', async () => {
  const { svc, project, home } = await stacked()
  await svc.put(`/v1/projects/${project.id}/stack-measure`, {
    command: 'echo "{url} on {branch} took"; case {pr_number} in 1) echo 100;; 2) echo 110;; 3) echo 400;; esac',
    unit: 'ms',
    samples: 2,
    badgeId: 'review',
  })
  const events = await svc.events()

  const started = (await svc.post(`/v1/worktrees/${home.id}/stack/measure`, {})).body as StackMeasureRun
  expect(started).toMatchObject({ state: 'running', worktreeId: home.id, samples: 2, unit: 'ms', against: 'Review App' })
  const run = await settle(svc, home.id)

  expect(run).toMatchObject({ id: started.id, state: 'done', against: 'Review App' })
  expect(run.branches).toEqual([
    { branch: 'one', pr: 1, url: 'https://review-1.example.com', samples: [100, 100], median: 100, error: null },
    { branch: 'two', pr: 2, url: 'https://review-2.example.com', samples: [110, 110], median: 110, error: null },
    { branch: 'three', pr: 3, url: 'https://review-3.example.com', samples: [400, 400], median: 400, error: null },
  ])
  const sent = await events.next((m) => m.channel === 'github:stack-measure' && (m.payload as StackMeasureRun).state === 'done')
  expect(sent.payload).toEqual(run)
  events.close()
})

test('a branch whose command fails is left out with why, and the others are still measured', async () => {
  const { svc, project, home } = await stacked()
  await svc.put(`/v1/projects/${project.id}/stack-measure`, { command: 'if [ {branch} = two ]; then echo boom >&2; exit 2; fi; echo 7', unit: '', samples: 1, badgeId: null })

  await svc.post(`/v1/worktrees/${home.id}/stack/measure`, {})
  const run = await settle(svc, home.id)

  expect(run.branches.map((b) => [b.branch, b.median, b.error])).toEqual([['one', 7, null], ['two', null, 'The command exited with code 2. boom'], ['three', 7, null]])
})

test('stopping a run keeps it as stopped, and measuring needs a command first', async () => {
  const { svc, project, home } = await stacked()
  expect(await svc.post(`/v1/worktrees/${home.id}/stack/measure`, {})).toMatchObject({ status: 409, body: { error: 'no_measure_command' } })
  await svc.put(`/v1/projects/${project.id}/stack-measure`, { command: 'sleep 20; echo 1', unit: 'ms', samples: 3, badgeId: null })

  await svc.post(`/v1/worktrees/${home.id}/stack/measure`, {})
  expect((await svc.post(`/v1/worktrees/${home.id}/stack/measure/stop`, {})).status).toBe(204)
  const run = await settle(svc, home.id)

  expect(run.state).toBe('stopped')
  expect(run.branches.every((b) => b.samples.length === 0)).toBe(true)
})

test('a sample is the last number the command printed', () => {
  expect(sampleOf('GET /api 200\ntook 412.5 ms\n')).toBe(412.5)
  expect(sampleOf('0.0123')).toBe(0.0123)
  expect(sampleOf('no numbers')).toBeNull()
})

test('the summary gives each median bottom first, how it moved on the branch below, and the biggest move', () => {
  const branch = (name: string, pr: number | null, samples: number[], median: number | null, error: string | null = null) => ({ branch: name, pr, url: null, samples, median, error })
  const run: StackMeasureRun = {
    id: 'r', projectId: 'p', stackId: 's', worktreeId: 'w', startedAt: 0, finishedAt: 1, state: 'done', command: 'time-it', unit: 'ms', samples: 3, against: 'Review App',
    branches: [branch('one', 1, [118, 120, 131], 120), branch('two', 2, [120, 125, 126], 125), branch('three', null, [400, 410, 415], 410), branch('four', 4, [], null, 'It has no link.')],
  }
  expect(measureSummary(run)).toBe([
    'Measured `time-it` against Review App: a warm-up, then 3 samples of each branch, in ms.',
    'Medians, bottom first:',
    '1. one (#1): 120 (118 to 131)',
    '2. two (#2): 125 (120 to 126), +5 (+4.17%) on one',
    '3. three: 410 (400 to 415), +285 (+228%) on two. The biggest change.',
    'Not measured:',
    '- four: It has no link.',
  ].join('\n'))
})
