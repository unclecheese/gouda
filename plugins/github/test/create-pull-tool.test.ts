import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { DECLINED } from '@gouda/plugin-agents/server/tools.ts'
import { callAskedTool, FAKE_AGENT, newSession, noClaude, sessionStarts, prompt } from '@gouda/plugin-agents/test/support.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { git } from '@gouda/server/test/repos.ts'
import { bootGitHub, widgetsProject } from './support.ts'

let env: Awaited<ReturnType<typeof bootGitHub>> | undefined
afterEach(async () => {
  await env?.close()
  env = undefined
})

/**
 * A connected service whose agents have the github plugin's tools, on a project that pushes to a local
 * bare repo, never to GitHub, with a session on a feature worktree off main that has one commit.
 */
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
  const { repo, project } = await widgetsProject(env.svc)
  const origin = realpathSync(await mkdtemp(join(tmpdir(), 'gouda-origin-')))
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  git(repo, 'remote', 'set-url', '--push', 'origin', origin)
  git(repo, 'push', '-q', 'origin', 'main')
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main')
  const worktree = await createWorktree(env.svc, project, { name: 'Add widgets' })
  await commit(worktree, 'a.txt', 'Add a')
  return { ...env, agentState, repo, origin, worktree, session: await newSession(env.svc, worktree) }
}

async function commit(worktree: Worktree, file: string, message: string) {
  await writeFile(join(worktree.path, file), `${file}\n`)
  git(worktree.path, 'add', file)
  git(worktree.path, 'commit', '-qm', message)
}

const created = (gh: NonNullable<typeof env>['gh']) => gh.state.requests.filter((r) => r.method === 'POST' && r.path === '/repos/acme/widgets/pulls')
const linkedPull = async (svc: NonNullable<typeof env>['svc'], worktree: Worktree) =>
  ((await svc.get('/v1/github/prs')).body as Record<string, PullRequest>)[worktree.id]

test('Claude calls github_pull_create without a card of its own, so Gouda’s card is the only one', async () => {
  const { svc, agentState, session } = await setup()
  await prompt(svc, session.id, 'echo hi')
  await waitFor(async () => sessionStarts(agentState).length > 0)

  const allowed = sessionStarts(agentState)[0]!.meta?.claudeCode?.options?.allowedTools ?? []
  expect(allowed).toEqual(expect.arrayContaining(['mcp__gouda__pr_overview', 'mcp__gouda__github_pull_create']))
})

test('an allowed pull request is pushed, opened and linked, and the card showed what it would open', async () => {
  const { svc, gh, origin, worktree, session } = await setup()

  const { request, call } = await callAskedTool(svc, session.id, 'github_pull_create', { title: 'Add widgets', body: 'Adds them.', draft: true }, 'allow')

  expect(request).toMatchObject({
    kind: 'permission',
    title: 'Open a pull request',
    body: `Title: Add widgets\nHead: ${worktree.branch}\nBase: main\nDraft: yes\nPush: ${worktree.branch} to origin first\n\nAdds them.`,
  })
  expect(git(origin, 'rev-parse', worktree.branch)).toBe(git(worktree.path, 'rev-parse', 'HEAD'))
  expect(JSON.parse(created(gh)[0]!.body)).toEqual({ head: worktree.branch, base: 'main', title: 'Add widgets', body: 'Adds them.', draft: true })
  const pr = await linkedPull(svc, worktree)
  expect(pr).toMatchObject({ title: 'Add widgets', state: 'draft', headBranch: worktree.branch })
  expect(call).toMatchObject({ status: 'completed', title: `Opened PR #${pr!.number}` })
  expect(JSON.parse(call.output!)).toMatchObject({ number: pr!.number, url: pr!.url, title: 'Add widgets' })
})

test('the card names the base and draft as given, and leaves out the push when origin has the branch', async () => {
  const { svc, worktree, session } = await setup()
  git(worktree.path, 'push', '-q', '--set-upstream', 'origin', 'HEAD')
  await svc.get(`/v1/worktrees/${worktree.id}/status`)

  const { request } = await callAskedTool(svc, session.id, 'github_pull_create', { title: 'Add widgets', base: 'release' }, 'reject')

  expect(request).toMatchObject({ title: 'Open a pull request', body: `Title: Add widgets\nHead: ${worktree.branch}\nBase: release\nDraft: no` })
})

test('the card names the push remote the branch would be pushed to first', async () => {
  const { svc, repo, worktree, session } = await setup()
  git(repo, 'remote', 'add', 'mine', 'git@github.com:octocat/widgets.git')
  git(repo, 'config', `branch.${worktree.branch}.pushRemote`, 'mine')
  await svc.get(`/v1/worktrees/${worktree.id}/status`)

  const { request } = await callAskedTool(svc, session.id, 'github_pull_create', { title: 'Add widgets' }, 'reject')

  expect(request.body).toContain(`Push: ${worktree.branch} to mine first`)
})

test('a pull request the user turns down is neither pushed nor opened', async () => {
  const { svc, gh, origin, worktree, session } = await setup()

  const { call } = await callAskedTool(svc, session.id, 'github_pull_create', { title: 'Add widgets' }, 'reject')

  expect(call).toMatchObject({ status: 'failed', title: 'Declined: open a pull request', output: DECLINED })
  expect(created(gh)).toEqual([])
  expect(execFileSync('git', ['-C', origin, 'branch', '--list', worktree.branch!], { encoding: 'utf8' })).toBe('')
  expect(await linkedPull(svc, worktree)).toBeUndefined()
})

test("GitHub's reason for turning it down is told to Claude, and the pull request already open links", async () => {
  const { svc, gh, worktree, session } = await setup()
  gh.state.pulls.set('acme/widgets', [{ number: 7, title: 'Made elsewhere', state: 'open', head: worktree.branch! }])

  const { call } = await callAskedTool(svc, session.id, 'github_pull_create', { title: 'Add widgets' }, 'allow')

  expect(call).toMatchObject({ status: 'failed', title: 'Failed: open a pull request', output: `A pull request already exists for acme:${worktree.branch}.` })
  expect(gh.state.pulls.get('acme/widgets')!.map((p) => p.number)).toEqual([7])
  expect(await linkedPull(svc, worktree)).toMatchObject({ number: 7 })
})

test('a worktree that already has a pull request says so', async () => {
  const { svc, gh, worktree, session } = await setup()
  await callAskedTool(svc, session.id, 'github_pull_create', { title: 'Add widgets' }, 'allow')

  const { call } = await callAskedTool(svc, session.id, 'github_pull_create', { title: 'Again' }, 'allow')

  expect(call).toMatchObject({ status: 'failed', output: 'This worktree already has a pull request.' })
  expect(created(gh)).toHaveLength(1)
  expect((await linkedPull(svc, worktree))?.title).toBe('Add widgets')
})
