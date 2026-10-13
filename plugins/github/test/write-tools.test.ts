import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { DECLINED } from '@gouda/plugin-agents/server/tools.ts'
import { bootWithAgents, callAskedTool, callTool, FAKE_AGENT, newSession, noClaude, sessionStarts, sessionState, transcript } from '@gouda/plugin-agents/test/support.ts'
import type { WorkflowRunDetail } from '@gouda/plugin-workflows/contract.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { PullDetail } from '../src/contract.ts'
import { githubPlugin } from '../src/server/plugin.ts'
import { bootGitHub, connectGitHub, graphqlCalls, PR, widgetsProject } from './support.ts'
import { stubDetail, stubGitHub, type StubPull, type StubThread } from './stub-github.ts'

const OPEN: StubPull = { number: 7, title: 'Add widgets', state: 'open', head: 'main' }

const thread: StubThread = {
  id: 'T_1', isResolved: false, path: 'src/a.ts', line: 4, diffSide: 'RIGHT',
  comments: [{ id: 'TC_1', databaseId: 101, author: { login: 'bo' }, bodyHTML: '<p>Rename this.</p>', createdAt: '2026-10-02T00:00:00Z' }],
}

const closers: Array<() => Promise<void>> = []
const temps: string[] = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** A connected service whose agents have the github plugin's tools, and a session on acme/widgets' primary worktree, linked to #7. */
async function boot(pulls: StubPull[] = [OPEN]) {
  const gh = await stubGitHub()
  const github = githubPlugin({ apiBase: gh.base, webBase: gh.base, clientId: 'client-xyz', syncIntervalMs: 0 })
  const { svc, agentState } = await bootWithAgents({ tools: github.agentTools, plugins: [github] })
  closers.push(async () => {
    await svc.close()
    await gh.close()
  })
  await connectGitHub(svc, gh)
  gh.state.pulls.set('acme/widgets', pulls)
  gh.state.details.set('acme/widgets#7', stubDetail(7, { title: 'Add widgets', headRefName: 'main', reviewThreads: [structuredClone(thread)] }))
  const { project } = await widgetsProject(svc)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await svc.post('/v1/github/sync', {})
  return { svc, gh, agentState, session: await newSession(svc, worktree) }
}

const posts = (gh: Awaited<ReturnType<typeof boot>>['gh']) => gh.state.requests.filter((r) => r.method === 'POST' && r.path.startsWith('/repos/'))

test('Claude calls the pull request tools without a card of its own, so Gouda’s card for a write is the only one', async () => {
  const { svc, agentState, session } = await boot()
  await svc.post(`/v1/sessions/${session.id}/prompt`, { text: 'echo hi' })
  await waitFor(async () => sessionStarts(agentState).length > 0)

  const allowed = sessionStarts(agentState)[0]!.meta?.claudeCode?.options?.allowedTools ?? []
  expect(allowed).toEqual(expect.arrayContaining(['mcp__gouda__pr_overview', 'mcp__gouda__pr_review_comments', 'mcp__gouda__pr_reply', 'mcp__gouda__pr_resolve_thread', 'mcp__gouda__pr_comment']))
})

test('an allowed comment posts to the conversation and lands in the mirror', async () => {
  const { svc, gh, session } = await boot()

  const { request, call } = await callAskedTool(svc, session.id, 'pr_comment', { body: 'All addressed.' }, 'allow')

  expect(request).toMatchObject({ kind: 'permission', title: 'Comment on the PR', body: 'All addressed.' })
  expect(JSON.stringify(request)).not.toContain('mcp__gouda__')
  expect(call).toMatchObject({ status: 'completed', title: 'Commented on the PR', output: 'Commented on pull request #7.' })
  const asked = posts(gh).find((r) => r.path === '/repos/acme/widgets/issues/7/comments')!
  expect(JSON.parse(asked.body)).toEqual({ body: 'All addressed.' })
  expect(((await svc.get(`${PR}/7`)).body as PullDetail).comments.map((c) => c.body)).toEqual(['<p>All addressed.</p>'])
})

test('an allowed reply goes to the thread by its first comment, and its row says where', async () => {
  const { svc, gh, session } = await boot()
  await callTool(svc, session.id, 'pr_review_comments')

  const { request, call } = await callAskedTool(svc, session.id, 'pr_reply', { threadId: 'T_1', body: 'Renamed.' }, 'allow')

  expect(request).toMatchObject({ title: 'Reply on src/a.ts:4', body: 'Renamed.' })
  expect(call).toMatchObject({ status: 'completed', title: 'Replied on src/a.ts:4', output: 'Replied on src/a.ts:4 in pull request #7.' })
  expect(posts(gh).at(-1)).toMatchObject({ path: '/repos/acme/widgets/pulls/7/comments/101/replies', body: JSON.stringify({ body: 'Renamed.' }) })
})

test('an allowed resolve resolves the thread on GitHub and in the mirror', async () => {
  const { svc, gh, session } = await boot()
  await callTool(svc, session.id, 'pr_review_comments')

  const { request, call } = await callAskedTool(svc, session.id, 'pr_resolve_thread', { threadId: 'T_1' }, 'allow')

  expect(request).toMatchObject({ title: 'Resolve a thread on src/a.ts' })
  expect(request.body).toBeUndefined()
  expect(call).toMatchObject({ status: 'completed', title: 'Resolved a thread on src/a.ts', output: 'Resolved the thread on src/a.ts:4 in pull request #7.' })
  const mutation = JSON.parse(graphqlCalls(gh).at(-1)!.body)
  expect(mutation.query).toContain('resolveReviewThread')
  expect(mutation.variables).toEqual({ id: 'T_1' })
  gh.state.graphqlErrors = ['down']
  expect(((await svc.get(`${PR}/7`)).body as PullDetail).threads[0]!.resolved).toBe(true)
})

test('a card for a thread Gouda has not read names it by its id', async () => {
  const { svc, session } = await boot()

  const { request: reply } = await callAskedTool(svc, session.id, 'pr_reply', { threadId: 'T_1', body: 'Renamed.' }, 'reject')
  const { request: resolve } = await callAskedTool(svc, session.id, 'pr_resolve_thread', { threadId: 'T_1' }, 'reject')

  expect(reply.title).toBe('Reply on thread T_1')
  expect(resolve.title).toBe('Resolve thread T_1')
})

test('a write the user turns down never reaches GitHub', async () => {
  const { svc, gh, session } = await boot()

  for (const [tool, input] of [['pr_comment', { body: 'Hi' }], ['pr_reply', { threadId: 'T_1', body: 'Hi' }], ['pr_resolve_thread', { threadId: 'T_1' }]] as const) {
    const { call } = await callAskedTool(svc, session.id, tool, input, 'reject')
    expect(call).toMatchObject({ status: 'failed', verb: 'declined', output: DECLINED })
  }
  expect(posts(gh)).toEqual([])
  expect(graphqlCalls(gh).filter((r) => r.body.includes('mutation'))).toEqual([])
})

test('a thread the pull request lacks is named back to Claude, and nothing is written', async () => {
  const { svc, gh, session } = await boot()

  const { call } = await callAskedTool(svc, session.id, 'pr_reply', { threadId: 'T_9', body: 'Done' }, 'allow')

  expect(call).toMatchObject({ status: 'failed', title: 'Failed: reply on thread T_9', output: "Pull request #7 has no review thread T_9. pr_review_comments lists its threads' ids." })
  expect(posts(gh)).toEqual([])
})

test('without a linked pull request, a write says so', async () => {
  const { svc, session } = await boot([])
  const { call } = await callAskedTool(svc, session.id, 'pr_comment', { body: 'Hi' }, 'allow')
  expect(call).toMatchObject({ status: 'completed', output: 'No pull request is linked to this worktree.' })
})

test('a workflow step whose Claude asks to write to GitHub needs you, and nothing is posted until it is answered', async () => {
  const home = temp('gouda-home-')
  const agentState = temp('gouda-fake-agent-')
  const env = await bootGitHub({
    plugins: (github) => {
      const agents = agentsPlugin({
        launch: () => ({ file: process.execPath, args: [FAKE_AGENT], env: { FAKE_AGENT_STATE: agentState } }),
        listClaudeSessions: async () => [],
        claude: noClaude,
        tools: github.agentTools,
      })
      return [agents, workflowsPlugin({ home, github, agents })]
    },
  })
  closers.push(env.close)
  env.gh.state.pulls.set('acme/widgets', [OPEN])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { headRefName: 'main' }))
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'report.toml'),
    'format_version = 1\nname = "Report"\nposture = "autonomous"\n[[steps]]\nid = "post"\nname = "Post"\nprompt = \'mcp:pr_comment {"body":"Done"}\'\n')
  const events = await env.svc.events()

  const started = await env.svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:report' })
  const runId = (started.body as WorkflowRunDetail).id

  expect((await events.next((m) => m.channel === 'workflows:notice')).payload).toMatchObject({ runId, stepId: 'post', kind: 'gate', message: 'Report needs you: Post' })
  events.close()
  const session = await waitFor(async () => ((await env.svc.get('/v1/sessions')).body as Session[])[0])
  expect(await sessionState(env.svc, session.id)).toBe('needs_input')
  expect((await transcript(env.svc, session.id)).find((e) => e.type === 'request')).toMatchObject({ kind: 'permission', title: 'Comment on the PR', body: 'Done' })
  expect(((await env.svc.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail).steps[0]!.status).toBe('running')
  expect(posts(env.gh)).toEqual([])
})
