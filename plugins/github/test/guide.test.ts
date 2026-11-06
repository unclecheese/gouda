import { afterEach, expect, test } from 'vitest'
import type { TurnResult } from '@gouda/plugin-agents/contract/turns.ts'
import type { HttpError } from '@gouda/server/http.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { git } from '@gouda/server/test/repos.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { stepPage, type GuideView } from '../src/guide/model.ts'
import { GUIDE_SCHEMA } from '../src/server/guide/prompt.ts'
import { closeGuides, closing, setupGuides } from './guide-support.ts'
import { bootGitHub, widgetsProject } from './support.ts'

afterEach(closeGuides)

test('a guide is one read-only turn over every hunk, stored after the coverage and note checks', async () => {
  const t = await setupGuides()
  t.hold()

  const started = await t.guides.generate('wt', { focus: 'The greeting matters most.' })

  expect(started.guide).toMatchObject({ status: 'generating', pullNumber: 7, baseRef: 'main', headSha: t.head })
  t.release()
  const view = await t.settled()
  expect(t.asked).toHaveLength(1)
  const [request] = t.asked
  expect(request).toMatchObject({ worktreeId: 'wt', readOnly: true, schema: GUIDE_SCHEMA, origin: { kind: 'guide' }, title: 'Review guide · #7' })
  expect(request!.prompt).toContain('The greeting matters most.')
  expect(request!.context![0]!.content).toContain('### src/greet.ts#1\n@@ -0,0 +1,3 @@')
  expect(request!.context![0]!.content).toContain('### notes.md#1')
  expect(view.guide).toMatchObject({ status: 'ready', sessionId: 's1', costUsd: 0.12, error: null })
  expect(view.guide!.guide!.steps.map((step) => step.items.map((item) => item.id))).toEqual([['src/greet.ts#1']])
  expect(view.guide!.guide!.steps[0]!.notes).toMatchObject([{ line: 2, tone: 'risk' }])
  expect(view.guide!.guide!.uncovered.map((item) => item.id)).toEqual(['notes.md#1', 'old.ts#1'])
  expect(view).toMatchObject({ pull: { number: 7, headSha: t.head }, stale: false, matchesPull: true })
  expect(t.closed).toEqual(['s1'])
  expect(t.changes.every((id) => id === 'wt') && t.changes.length >= 3).toBe(true)
})

test('asking again while a guide is being written joins it', async () => {
  const t = await setupGuides()
  t.hold()

  await t.guides.generate('wt')
  await waitFor(async () => t.asked.length === 1)
  const again = await t.guides.generate('wt')

  expect(again.guide?.status).toBe('generating')
  t.release()
  await t.settled()
  expect(t.asked).toHaveLength(1)
})

test('a stopped turn leaves the guide failed, and trying again on the same commits carries on in its session', async () => {
  const t = await setupGuides()
  t.hold()
  await t.guides.generate('wt')
  await waitFor(async () => (await t.guides.view('wt')).guide?.sessionId === 's1')

  t.guides.stop('wt')

  expect((await t.settled()).guide).toMatchObject({ status: 'failed', error: 'Stopped before the guide was ready.', sessionId: 's1', guide: null })
  expect(t.closed).toEqual([])
  t.release()
  await t.guides.generate('wt')
  t.release()
  expect((await t.settled()).guide?.status).toBe('ready')
  expect(t.asked[1]!.sessionId).toBe('s1')
})

test("a turn that doesn't answer leaves the guide failed with Claude's error", async () => {
  const t = await setupGuides({ answer: () => ({ status: 'malformed', structured: null, error: 'No JSON.' }) })

  await t.guides.generate('wt')

  expect((await t.settled()).guide).toMatchObject({ status: 'failed', error: 'No JSON.', costUsd: 0.12 })
})

test('a new commit makes the guide stale, and only a guide on the pull request head matches it', async () => {
  const t = await setupGuides()
  await t.guides.generate('wt')
  await t.settled()

  t.setPull({ number: 7, baseRef: 'main', remote: 'origin', headSha: 'f'.repeat(40) })
  expect(await t.guides.view('wt')).toMatchObject({ stale: false, matchesPull: false })
  git(t.repo, 'commit', '-q', '--allow-empty', '-m', 'more')
  expect(await t.guides.view('wt')).toMatchObject({ stale: true })
})

test('progress marks the pages and notes the guide has, undoes them, and refuses the rest', async () => {
  const t = await setupGuides()
  const refused = (work: Promise<unknown>) => work.then(() => null, (error: HttpError) => error.status)
  expect(await refused(t.guides.mark('wt', { page: 'overview', done: true }))).toBe(409)
  await t.guides.generate('wt')
  await t.settled()

  await t.guides.mark('wt', { page: 'overview', done: true })
  await t.guides.mark('wt', { page: stepPage(2), done: true })
  let view: GuideView = await t.guides.mark('wt', { note: 'src/greet.ts#1:new:2', done: true })
  expect(view.guide!.progress).toEqual({ pages: ['overview', 'step-2'], notes: ['src/greet.ts#1:new:2'] })
  view = await t.guides.mark('wt', { page: 'overview', done: false })
  expect(view.guide!.progress.pages).toEqual(['step-2'])
  expect(await refused(t.guides.mark('wt', { page: stepPage(3), done: true }))).toBe(400)
  expect(await refused(t.guides.mark('wt', { note: 'src/greet.ts#1:new:3', done: true }))).toBe(400)
})

test("a worktree with no pull request, or one that changes nothing, can't have a guide, and asking doesn't hold the next try", async () => {
  const t = await setupGuides()
  const refused = (work: Promise<unknown>) => work.then(() => null, (error: HttpError) => [error.status, error.message])

  t.setPull(null)
  expect(await refused(t.guides.generate('wt'))).toEqual([409, 'This worktree has no pull request to guide.'])
  t.setPull({ number: 7, baseRef: 'feature', remote: 'origin', headSha: null })
  expect(await refused(t.guides.generate('wt'))).toEqual([409, 'This branch changes nothing against feature.'])
  t.setPull({ number: 7, baseRef: 'nowhere', remote: 'origin', headSha: null })
  expect(await refused(t.guides.generate('wt'))).toEqual([409, "Couldn't find where this branch leaves nowhere."])
  expect(await refused(t.guides.generate('wt', { focus: 'x'.repeat(2_001) }))).toEqual([400, expect.any(String)])
  expect(t.asked).toHaveLength(0)
  expect((await t.guides.view('wt')).guide).toBeNull()
})

test('a guide being written when Gouda restarts reads as failed, and a deleted worktree takes its guide with it', async () => {
  const t = await setupGuides()
  t.hold()
  await t.guides.generate('wt')

  const after = t.make()

  expect((await after.view('wt')).guide).toMatchObject({ status: 'failed', error: 'Gouda restarted while Claude was writing this guide.' })
  await t.guides.forget('wt')
  expect((await t.guides.view('wt')).guide).toBeNull()
})

test('the service answers the Guide tab for a worktree, and refuses what it can’t do', async () => {
  const turns = { executeTurn: async (): Promise<TurnResult> => { throw new Error('not asked') }, closeSession: async () => undefined }
  let offered: typeof turns | null = null
  const env = await bootGitHub({ github: { turns: () => offered } })
  closing.push(() => env.close())
  const { project } = await widgetsProject(env.svc)
  const [main] = (await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  const path = `/v1/worktrees/${main!.id}/guide`

  expect((await env.svc.get(path)).body).toEqual({ pull: null, guide: null, stale: false, matchesPull: false })
  expect((await env.svc.post(`${path}/generate`, {})).status).toBe(503)
  offered = turns
  expect((await env.svc.post(`${path}/generate`, {})).body).toMatchObject({ error: 'no_pull' })
  expect((await env.svc.post(`${path}/generate`, { focus: 3 })).status).toBe(400)
  expect((await env.svc.post(`${path}/progress`, { page: 'overview' })).status).toBe(400)
  expect((await env.svc.post(`${path}/progress`, { page: 'overview', note: 'x', done: true })).status).toBe(400)
  expect((await env.svc.post(`${path}/progress`, { page: 'overview', done: true })).status).toBe(409)
  expect((await env.svc.get('/v1/worktrees/nope/guide')).status).toBe(404)
})
