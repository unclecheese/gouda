import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { DECLINED } from '@gouda/plugin-agents/server/tools.ts'
import { callAskedTool, callTool, FAKE_AGENT, newSession, noClaude } from '@gouda/plugin-agents/test/support.ts'
import type { PullDetail } from '../src/contract.ts'
import { bootGitHub, PR, widgetsProject } from './support.ts'
import { stubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

/** A connected service whose agents have the github plugin's tools, and a session on acme/widgets' primary worktree, linked to #7. */
async function setup() {
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-fake-agent-'))
  env = await bootGitHub({
    plugins: (github) => [agentsPlugin({
      launch: () => ({ file: process.execPath, args: [FAKE_AGENT], env: { FAKE_AGENT_STATE: agentState } }),
      listClaudeSessions: async () => [],
      claude: noClaude,
      tools: github.agentTools,
    })],
  })
  env.gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Add widgets', state: 'open', head: 'main' }])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { title: 'Add widgets', body: 'Adds widgets.', headRefName: 'main' }))
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})
  return { ...env, session: await newSession(env.svc, worktree) }
}

/** Has Claude read the pull request with pr_overview, and returns the edit version it was given. */
async function overviewVersion(svc: NonNullable<typeof env>['svc'], sessionId: string): Promise<string> {
  const { output } = await callTool(svc, sessionId, 'pr_overview')
  return /^Edit version: (\w+)$/m.exec(output ?? '')![1]!
}

const patches = (gh: NonNullable<typeof env>['gh']) => gh.state.requests.filter((r) => r.method === 'PATCH' && r.path === '/repos/acme/widgets/pulls/7')

test('an allowed edit asks with the new title and body, then writes them', async () => {
  const { svc, gh, session } = await setup()
  const version = await overviewVersion(svc, session.id)

  const { request, call } = await callAskedTool(svc, session.id, 'pr_edit', { version, title: 'Add more widgets', body: 'Adds widgets.\n\nAnd more.' }, 'allow')

  expect(request).toMatchObject({ kind: 'permission', title: 'Edit the PR', body: 'Title: Add more widgets\n\nAdds widgets.\n\nAnd more.' })
  expect(call).toMatchObject({ status: 'completed', title: 'Edited the PR', output: expect.stringMatching(/^Edited pull request #7\. Its edit version is now \w+\.$/) })
  expect(patches(gh).map((r) => JSON.parse(r.body))).toEqual([{ title: 'Add more widgets', body: 'Adds widgets.\n\nAnd more.' }])
  expect(((await svc.get(`${PR}/7`)).body as PullDetail).pull).toMatchObject({ title: 'Add more widgets', body: 'Adds widgets.\n\nAnd more.' })
})

test('a body-only edit leaves a title changed on GitHub since alone', async () => {
  const { svc, gh, session } = await setup()
  const version = await overviewVersion(svc, session.id)
  gh.state.details.get('acme/widgets#7')!.title = 'Renamed on github.com'

  const { request, call } = await callAskedTool(svc, session.id, 'pr_edit', { version, body: 'Better.' }, 'allow')

  expect(request).toMatchObject({ title: 'Edit the PR', body: 'Better.' })
  expect(call).toMatchObject({ status: 'completed' })
  expect(patches(gh).map((r) => JSON.parse(r.body))).toEqual([{ body: 'Better.' }])
  expect(gh.state.details.get('acme/widgets#7')!.title).toBe('Renamed on github.com')
})

test('an edit to a field changed on GitHub since Claude read it is refused, and Claude is told to read it again', async () => {
  const { svc, gh, session } = await setup()
  const version = await overviewVersion(svc, session.id)
  gh.state.details.get('acme/widgets#7')!.body = 'Someone else wrote this.'

  const { call } = await callAskedTool(svc, session.id, 'pr_edit', { version, body: 'Mine.' }, 'allow')

  expect(call).toMatchObject({ status: 'failed', title: 'Failed: edit the PR' })
  expect(call.output).toBe("Someone changed the pull request's description on GitHub since you read it. Read it again with pr_overview before editing it.")
  expect(patches(gh)).toEqual([])
  expect((await callTool(svc, session.id, 'pr_overview')).output).toContain('Someone else wrote this.')
})

test("an edit made on GitHub after Claude read the pull request is caught even once Gouda has synced it", async () => {
  const { svc, gh, session } = await setup()
  const version = await overviewVersion(svc, session.id)
  gh.state.details.get('acme/widgets#7')!.body = 'Someone else wrote this.'
  await svc.get(`${PR}/7?force=1`)

  const { call } = await callAskedTool(svc, session.id, 'pr_edit', { version, body: 'Mine.' }, 'allow')

  expect(call).toMatchObject({ status: 'failed', title: 'Failed: edit the PR' })
  expect(patches(gh)).toEqual([])
  expect(gh.state.details.get('acme/widgets#7')!.body).toBe('Someone else wrote this.')
})

test('a second edit starts from the version the first one gave', async () => {
  const { svc, gh, session } = await setup()
  const first = await callAskedTool(svc, session.id, 'pr_edit', { version: await overviewVersion(svc, session.id), title: 'Add more widgets' }, 'allow')
  const version = /edit version is now (\w+)\./.exec(first.call.output ?? '')![1]!

  const { call } = await callAskedTool(svc, session.id, 'pr_edit', { version, body: 'Adds even more widgets.' }, 'allow')

  expect(call).toMatchObject({ status: 'completed' })
  expect(gh.state.details.get('acme/widgets#7')).toMatchObject({ title: 'Add more widgets', body: 'Adds even more widgets.' })
})

test('an edit the user turns down never reaches GitHub', async () => {
  const { svc, gh, session } = await setup()

  const { call } = await callAskedTool(svc, session.id, 'pr_edit', { version: 'abc', title: 'Nope' }, 'reject')

  expect(call).toMatchObject({ status: 'failed', verb: 'declined', output: DECLINED })
  expect(patches(gh)).toEqual([])
})
