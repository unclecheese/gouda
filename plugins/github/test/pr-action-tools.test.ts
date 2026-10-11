import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { DECLINED } from '@gouda/plugin-agents/server/tools.ts'
import { callAskedTool, callTool, FAKE_AGENT, newSession } from '@gouda/plugin-agents/test/support.ts'
import { bootGitHub, graphqlCalls, widgetsProject, type StubGitHub } from './support.ts'
import { stubDetail, type StubContext, type StubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

const HEAD = 'f00dfeedcafe0123456789abcdef0123456789ab'

const checkRun = (name: string, status: string, conclusion: string | null): StubContext =>
  ({ __typename: 'CheckRun', id: `CR_${name}`, name, status, conclusion, detailsUrl: null, checkSuite: null })

/** A connected service whose agents have the github plugin's tools, and a session on acme/widgets' primary worktree, linked to #7. */
async function setup(detail: Partial<StubDetail> = {}) {
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-fake-agent-'))
  env = await bootGitHub({
    plugins: (github) => [agentsPlugin({
      launch: () => ({ file: process.execPath, args: [FAKE_AGENT], env: { FAKE_AGENT_STATE: agentState } }),
      listClaudeSessions: async () => [],
      tools: github.agentTools,
    })],
  })
  env.gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Add widgets', state: 'open', head: 'main', sha: HEAD }])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { title: 'Add widgets', headRefName: 'main', headRefOid: HEAD, ...detail }))
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})
  return { ...env, session: await newSession(env.svc, worktree) }
}

const detailOf = (gh: StubGitHub) => gh.state.details.get('acme/widgets#7')!
const sent = (gh: StubGitHub, method: string, path: RegExp) =>
  gh.state.requests.filter((r) => r.method === method && path.test(r.path)).map((r) => (r.body ? JSON.parse(r.body) : null))
const writesTo = (gh: StubGitHub) => gh.state.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/repos/'))

test('pr_set_labels asks with the labels it adds and removes, then sets them', async () => {
  const { svc, gh, session } = await setup({ labels: [{ name: 'wip', color: 'cccccc' }] })

  const { request, call } = await callAskedTool(svc, session.id, 'pr_set_labels', { add: ['bug', 'docs'], remove: ['WIP', 'stale'] }, 'allow')

  expect(request).toMatchObject({ kind: 'permission', title: 'Label the PR', body: 'Add labels: bug, docs\nRemove labels: WIP, stale' })
  expect(call).toMatchObject({ status: 'completed', title: 'Labelled the PR', output: 'Pull request #7 is labelled bug, docs.' })
  expect(sent(gh, 'POST', /\/issues\/7\/labels$/)).toEqual([{ labels: ['bug', 'docs'] }])
  expect(gh.state.requests.filter((r) => r.method === 'DELETE').map((r) => r.path)).toEqual(['/repos/acme/widgets/issues/7/labels/wip'])
  expect(detailOf(gh).labels.map((l) => l.name)).toEqual(['bug', 'docs'])
})

test('pr_request_review asks with the people and teams it requests, then requests them', async () => {
  const { svc, gh, session } = await setup()
  gh.state.teams.set('acme', [{ slug: 'core', name: 'Core' }])

  const { request, call } = await callAskedTool(svc, session.id, 'pr_request_review', { logins: ['alice', 'bob'], teams: ['core'] }, 'allow')

  expect(request).toMatchObject({ title: 'Request reviews on the PR', body: 'Reviewers: alice, bob\nTeam reviewers: core' })
  expect(call).toMatchObject({ status: 'completed', title: 'Requested reviews on the PR', output: 'Requested reviews on pull request #7. It waits on alice, bob, the Core team.' })
  expect(sent(gh, 'POST', /\/pulls\/7\/requested_reviewers$/)).toEqual([{ reviewers: ['alice', 'bob'], team_reviewers: ['core'] }])
})

test('pr_mark_ready marks a draft ready for review, and converts a ready one back', async () => {
  const { svc, gh, session } = await setup({ isDraft: true })

  const ready = await callAskedTool(svc, session.id, 'pr_mark_ready', { ready: true }, 'allow')
  expect(ready.request).toMatchObject({ title: 'Mark the PR ready for review', body: 'Ready: yes' })
  expect(ready.call).toMatchObject({ status: 'completed', title: 'Marked the PR ready for review', output: 'Marked pull request #7 ready for review.' })
  expect(detailOf(gh).isDraft).toBe(false)

  const draft = await callAskedTool(svc, session.id, 'pr_mark_ready', { ready: false }, 'allow')
  expect(draft.request).toMatchObject({ title: 'Convert the PR to a draft', body: 'Ready: no' })
  expect(draft.call).toMatchObject({ status: 'completed', output: 'Converted pull request #7 to a draft.' })
  expect(detailOf(gh).isDraft).toBe(true)
})

test('pr_mark_ready says so when the pull request is already as asked, without writing', async () => {
  const { svc, gh, session } = await setup()

  const { call } = await callAskedTool(svc, session.id, 'pr_mark_ready', { ready: true }, 'allow')

  expect(call).toMatchObject({ status: 'completed', output: 'Pull request #7 is already ready for review.' })
  expect(graphqlCalls(gh).filter((r) => r.body.includes('mutation'))).toEqual([])
})

test('pr_review asks with its verdict, body and each inline comment, then submits them as one review at the head commit', async () => {
  const { svc, gh, session } = await setup()
  const comments = [
    { path: 'src/a.ts', line: 4, body: 'Rename this.' },
    { path: 'src/b.ts', line: 5, startLine: 2, side: 'LEFT', body: 'Why was this\ndeleted?' },
  ]

  const { request, call } = await callAskedTool(svc, session.id, 'pr_review', { event: 'REQUEST_CHANGES', body: 'A couple of things.', comments }, 'allow')

  expect(request).toMatchObject({
    title: 'Review the PR',
    body: [
      'Verdict: request changes',
      '',
      'A couple of things.',
      '',
      'Inline comments:',
      '- src/a.ts:4: Rename this.',
      '- src/b.ts:2-5 (old side): Why was this',
      '  deleted?',
    ].join('\n'),
  })
  expect(call).toMatchObject({ status: 'completed', title: 'Reviewed the PR', output: 'Reviewed pull request #7: requested changes, with 2 inline comments.' })
  expect(sent(gh, 'POST', /\/pulls\/7\/reviews$/)).toEqual([{
    event: 'REQUEST_CHANGES',
    body: 'A couple of things.',
    commit_id: HEAD,
    comments: [
      { path: 'src/a.ts', line: 4, side: 'RIGHT', body: 'Rename this.' },
      { path: 'src/b.ts', line: 5, side: 'LEFT', start_line: 2, start_side: 'LEFT', body: 'Why was this\ndeleted?' },
    ],
  }])
})

test("pr_review tells Claude GitHub's refusal of an approval on the user's own pull request", async () => {
  const { svc, gh, session } = await setup()
  gh.state.failures.push({ path: '/repos/acme/widgets/pulls/7/reviews', status: 422, body: { message: 'Validation Failed', errors: ['Can not approve your own pull request'] } })

  const { call } = await callAskedTool(svc, session.id, 'pr_review', { event: 'APPROVE', body: '' }, 'allow')

  expect(call).toMatchObject({ status: 'failed', output: "GitHub doesn't let you approve or request changes on your own pull request. Leave a Comment review instead." })
})

test('pr_close asks naming the pull request, then closes it', async () => {
  const { svc, gh, session } = await setup()
  await callTool(svc, session.id, 'pr_overview')

  const { request, call } = await callAskedTool(svc, session.id, 'pr_close', {}, 'allow')

  expect(request).toMatchObject({ title: 'Close the PR', body: 'Pull request: #7 Add widgets' })
  expect(call).toMatchObject({ status: 'completed', title: 'Closed the PR', output: 'Closed pull request #7.' })
  expect(sent(gh, 'PATCH', /\/pulls\/7$/)).toEqual([{ state: 'closed' }])
  expect(detailOf(gh).state).toBe('CLOSED')
})

test("pr_merge's card shows the method, the short head commit, the checks and the review state, and the merge sends that commit", async () => {
  const { svc, gh, session } = await setup({
    reviewDecision: 'APPROVED',
    checks: [checkRun('build', 'COMPLETED', 'SUCCESS'), checkRun('lint', 'COMPLETED', 'SUCCESS'), checkRun('e2e', 'IN_PROGRESS', null)],
    mergeStateStatus: 'UNSTABLE',
  })
  await callTool(svc, session.id, 'pr_overview')

  const { request, call } = await callAskedTool(svc, session.id, 'pr_merge', { method: 'rebase' }, 'allow')

  expect(request).toMatchObject({
    title: 'Merge the PR',
    body: ['Pull request: #7 Add widgets', 'Merge method: rebase', 'Commit: f00dfee', 'Checks: 2 passed, 1 pending', 'Review: approved'].join('\n'),
  })
  expect(call).toMatchObject({ status: 'completed', title: 'Merged the PR', output: 'Merged pull request #7 at f00dfee by rebasing.' })
  expect(sent(gh, 'PUT', /\/pulls\/7\/merge$/)).toEqual([{ merge_method: 'rebase', sha: HEAD }])
  expect(detailOf(gh).state).toBe('MERGED')
})

test("pr_merge merges with the user's default method for the repository when Claude names none", async () => {
  const { svc, gh, session } = await setup()
  gh.state.repoSettings.set('acme/widgets', { viewerDefaultMergeMethod: 'SQUASH' })
  await callTool(svc, session.id, 'pr_overview')

  const before = await callAskedTool(svc, session.id, 'pr_merge', {}, 'reject')
  await svc.get('/v1/github/repos/acme/widgets/merge-settings')
  const { request, call } = await callAskedTool(svc, session.id, 'pr_merge', {}, 'allow')

  expect(before.request.body).toContain("Merge method: the repository's default")
  expect(request.body).toContain('Merge method: squash')
  expect(call).toMatchObject({ status: 'completed', output: 'Merged pull request #7 at f00dfee by squashing.' })
  expect(sent(gh, 'PUT', /\/pulls\/7\/merge$/)).toEqual([{ merge_method: 'squash', sha: HEAD }])
})

test.each([
  ['BLOCKED', "Pull request #7 can't merge: required reviews or checks haven't passed."],
  ['BEHIND', "Pull request #7 can't merge: its branch is behind main and needs updating first."],
  ['DIRTY', "Pull request #7 can't merge: it has conflicts with its base to resolve first."],
  ['DRAFT', "Pull request #7 can't merge: it's a draft. Mark it ready for review first."],
  ['UNKNOWN', "Pull request #7 can't merge: GitHub hasn't worked out whether it can merge yet. Try again in a few seconds."],
])('pr_merge refuses a pull request whose merge state is %s, without asking GitHub to merge', async (status, reason) => {
  const { svc, gh, session } = await setup({ mergeStateStatus: status })
  await callTool(svc, session.id, 'pr_overview')

  const { call } = await callAskedTool(svc, session.id, 'pr_merge', {}, 'allow')

  expect(call).toMatchObject({ status: 'failed', title: 'Failed: merge the PR', output: reason })
  expect(sent(gh, 'PUT', /\/merge$/)).toEqual([])
})

test('pr_merge refuses when new commits arrived after the commit the user was shown', async () => {
  const { svc, gh, session } = await setup()
  await callTool(svc, session.id, 'pr_overview')
  detailOf(gh).headRefOid = 'beef000000000000000000000000000000000000'

  const { request, call } = await callAskedTool(svc, session.id, 'pr_merge', {}, 'allow')

  expect(request.body).toContain('Commit: f00dfee')
  expect(call).toMatchObject({ status: 'failed', output: 'New commits arrived on pull request #7 since the user was asked: its head is beef000, not f00dfee. Check them before merging.' })
  expect(sent(gh, 'PUT', /\/merge$/)).toEqual([])
})

test('pr_merge refuses a method the repository turns down', async () => {
  const { svc, gh, session } = await setup()
  gh.state.repoSettings.set('acme/widgets', { rebaseMergeAllowed: false })
  await callTool(svc, session.id, 'pr_overview')

  const { call } = await callAskedTool(svc, session.id, 'pr_merge', { method: 'rebase' }, 'allow')

  expect(call).toMatchObject({ status: 'failed', output: "This repository doesn't allow rebase merges. It allows merge, squash." })
  expect(sent(gh, 'PUT', /\/merge$/)).toEqual([])
})

test.each([
  ['pr_set_labels', { add: ['bug'] }, 'Declined: label the PR'],
  ['pr_request_review', { logins: ['alice'] }, 'Declined: request reviews on the PR'],
  ['pr_mark_ready', { ready: false }, 'Declined: convert the PR to a draft'],
  ['pr_review', { event: 'COMMENT', body: 'Looks fine.' }, 'Declined: review the PR'],
  ['pr_close', {}, 'Declined: close the PR'],
  ['pr_merge', {}, 'Declined: merge the PR'],
])('%s turned down never reaches GitHub', async (tool, input, title) => {
  const { svc, gh, session } = await setup()
  await callTool(svc, session.id, 'pr_overview')

  const { call } = await callAskedTool(svc, session.id, tool, input, 'reject')

  expect(call).toMatchObject({ status: 'failed', verb: 'declined', title, output: DECLINED })
  expect(writesTo(gh)).toEqual([])
  expect(graphqlCalls(gh).filter((r) => r.body.includes('mutation'))).toEqual([])
})
