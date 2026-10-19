import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { WorkflowNotice } from '../src/contract.ts'
import { boot, flow, scripted } from './support.ts'

const archive = (settings = '') => `
[[steps]]
id = "archive"
name = "Archive"
kind = "gouda:archive-worktree"
[steps.with]
${settings}
`

async function setup() {
  const t = await boot()
  const project = { id: t.worktree.projectId }
  const made = async (name: string) => createWorktree(t.svc, project as never, { name })
  const worktree = async (id: string) => ((await t.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]).find((w) => w.id === id)!
  const archived = async (id: string) => (await worktree(id)).archivedAt != null
  return { ...t, made, worktree, archived }
}

test('archiving the worktree a run works in waits until the run has finished done', async () => {
  const t = await setup()
  const feature = await t.made('feature')
  t.write('tidy', flow('Tidy', `${archive()}${scripted('after', 'say = "still here"', 'after = ["archive"]')}`), t.home)
  const run = await t.settled(await t.start('user:tidy', {}, feature))
  expect(run.status).toBe('done')
  expect(run.steps.map((step) => [step.stepId, step.status, step.result])).toEqual([['archive', 'done', 'feature is archived once the run finishes.'], ['after', 'done', 'still here']])
  expect(run.steps[0]!.structured).toEqual({ archived: false, deferred: true, worktreeId: feature.id, force: false })
  await waitFor(() => t.archived(feature.id))
})

test('a run that fails after its archive step leaves the worktree alone', async () => {
  const t = await setup()
  const feature = await t.made('feature')
  t.write('tidy', flow('Tidy', `${archive()}${scripted('after', 'fail = "nope"', 'after = ["archive"]')}`), t.home)
  const run = await t.settled(await t.start('user:tidy', {}, feature))
  expect(run.status).toBe('failed')
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(await t.archived(feature.id)).toBe(false)
})

test('a pull request’s worktree outside the run is archived straight away, and none with it archives nothing', async () => {
  const t = await setup()
  const other = await t.made('other')
  t.svc.service.ctx.worktrees.update(other.id, { prNumber: 42 })
  t.write('sweep', flow('Sweep', `[[inputs]]\nname = "pr"\n${archive('pr = "#${inputs.pr}"')}`), t.home)
  const run = await t.settled(await t.start('user:sweep', { pr: '42' }))
  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ result: 'Archived other.', structured: { archived: true, deferred: false, worktreeId: other.id } })
  expect(await t.archived(other.id)).toBe(true)

  const none = await t.settled(await t.start('user:sweep', { pr: '7' }))
  expect(none.steps[0]).toMatchObject({ status: 'done', result: 'No worktree has pull request #7.', structured: { archived: false, worktreeId: null } })
  const bad = await t.settled(await t.start('user:sweep', { pr: 'seven' }))
  expect(bad.steps[0]).toMatchObject({ status: 'failed', error: "'seven' isn't a pull request number." })
})

test('uncommitted changes fail the step unless it forces, and the project folder is never archived', async () => {
  const t = await setup()
  const feature = await t.made('feature')
  writeFileSync(join(feature.path, 'wip.txt'), 'unsaved')
  t.write('tidy', flow('Tidy', archive()), t.home)
  t.write('force', flow('Force', archive('force = true')), t.home)
  const refused = await t.settled(await t.start('user:tidy', {}, feature))
  expect(refused.steps[0]).toMatchObject({ status: 'failed', error: 'feature has 1 uncommitted change. Tick Force to archive it anyway.' })
  expect(await t.archived(feature.id)).toBe(false)

  await t.settled(await t.start('user:force', {}, feature))
  await waitFor(() => t.archived(feature.id))

  const main = await t.settled(await t.start('user:tidy'))
  expect(main.steps[0]).toMatchObject({ status: 'failed', error: 'Main is the project folder, so it stays.' })
})

test('a worktree that can’t be archived when the run finishes says why', async () => {
  const t = await setup()
  const feature = await t.made('feature')
  t.write('tidy', flow('Tidy', `${archive()}${scripted('dirty', 'say = "made a mess"\ndelayMs = 300', 'after = ["archive"]')}`), t.home)
  const events = await t.svc.events()
  const runId = await t.start('user:tidy', {}, feature)
  await t.until(runId, (run) => run.steps[0]!.status === 'done')
  writeFileSync(join(feature.path, 'wip.txt'), 'unsaved')
  await t.settled(runId)
  const notice = await events.next((m) => m.channel === 'workflows:notice' && (m.payload as WorkflowNotice).kind === 'run-failed')
  expect(notice.payload).toEqual({ worktreeId: feature.id, runId, kind: 'run-failed', message: 'Couldn’t archive feature: feature has 1 uncommitted changes.' })
  expect(await t.archived(feature.id)).toBe(false)
  events.close()
})
