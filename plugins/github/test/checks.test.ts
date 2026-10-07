import { afterEach, expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { bootGitHub, PR } from './support.ts'
import { stubDetail, type StubContext } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

const ACTIONS = '/v1/github/repos/acme/widgets/actions'
const run = (name: string, conclusion: string | null, status = 'COMPLETED'): StubContext => ({
  __typename: 'CheckRun', id: `K_${name}`, name, status, conclusion, detailsUrl: `https://ci/${name}`, checkSuite: { workflowRun: { databaseId: 55 } },
})

test("a run's jobs list their steps", async () => {
  env = await bootGitHub()
  env.gh.state.jobs.set(55, [{ id: 900, name: 'test', status: 'completed', conclusion: 'failure', steps: [
    { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' },
    { number: 2, name: 'Run tests', status: 'completed', conclusion: 'failure' },
  ] }])
  const res = await env.svc.get(`${ACTIONS}/runs/55/jobs`)
  expect(res.body).toEqual({ jobs: [{ id: 900, name: 'test', status: 'completed', conclusion: 'failure', steps: [
    { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' },
    { number: 2, name: 'Run tests', status: 'completed', conclusion: 'failure' },
  ] }] })
  expect(env.gh.state.requests.at(-1)!.path).toBe('/repos/acme/widgets/actions/runs/55/jobs?per_page=100')
})

test("a job's log follows GitHub's signed redirect without forwarding the token", async () => {
  env = await bootGitHub()
  env.gh.state.logs.set(900, '2026-10-01T00:00:00.000Z ##[group]Run tests\n2026-10-01T00:00:01.000Z boom\n')
  const res = await env.svc.get(`${ACTIONS}/jobs/900/logs`)
  expect(res.body).toEqual({ text: '2026-10-01T00:00:00.000Z ##[group]Run tests\n2026-10-01T00:00:01.000Z boom\n' })
  expect(env.gh.state.requests.find((r) => r.path === '/signed-logs/900')!.auth).toBeUndefined()
})

test("re-running asks GitHub to re-run the run's failed jobs, then refreshes the pull request", async () => {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { checks: [run('test', 'FAILURE')] }))
  await env.svc.get(`${PR}/7`)
  const events = await env.svc.events()
  expect((await env.svc.post(`${PR}/7/runs/55/rerun`)).status).toBe(200)
  expect(env.gh.state.requests.at(-1)).toMatchObject({ method: 'POST', path: '/repos/acme/widgets/actions/runs/55/rerun-failed-jobs' })
  await events.next((m) => m.channel === 'github:pr-synced')
  events.close()
  env.gh.state.details.get('acme/widgets#7')!.checks = [run('test', null, 'QUEUED')]
  await waitFor(async () => ((await env.svc.get(`${PR}/7`)).body as { checks: Array<{ status: string }> }).checks[0]?.status === 'QUEUED')
})

test('checks-changed fires only when a check actually changes', async () => {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { checks: [run('test', null, 'IN_PROGRESS'), run('lint', 'SUCCESS')] }))
  const events = await env.svc.events()
  await env.svc.get(`${PR}/7`)
  await events.next((m) => m.channel === 'github:checks-changed')

  env.gh.state.details.get('acme/widgets#7')!.title = 'Retitled'
  await env.svc.get(`${PR}/7?force=1`)
  await new Promise((r) => setTimeout(r, 50))
  expect(events.received.filter((m) => m.channel === 'github:checks-changed')).toEqual([])

  env.gh.state.details.get('acme/widgets#7')!.checks = [run('test', 'FAILURE'), run('lint', 'SUCCESS')]
  await env.svc.get(`${PR}/7?force=1`)
  expect((await events.next((m) => m.channel === 'github:checks-changed')).payload).toEqual({ repo: 'acme/widgets', number: 7 })
  events.close()
})
