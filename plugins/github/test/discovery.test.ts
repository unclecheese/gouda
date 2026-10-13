import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { PullRequest, Session, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import { git, initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import { agentsPlugin } from '../../agents/src/server/plugin.ts'
import { FAKE_AGENT, noClaude, turn } from '../../agents/test/support.ts'
import { githubPlugin } from '../src/server/plugin.ts'
import { stubGitHub } from './stub-github.ts'

let svc: TestService
let gh: Awaited<ReturnType<typeof stubGitHub>>
afterEach(async () => {
  await svc?.close()
  await gh?.close()
})

async function boot() {
  gh = await stubGitHub()
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-fake-agent-'))
  svc = await bootService({
    plugins: [
      githubPlugin({ apiBase: gh.base, webBase: gh.base, clientId: 'client-xyz', syncIntervalMs: 0 }),
      agentsPlugin({ launch: () => ({ file: process.execPath, args: [FAKE_AGENT], env: { FAKE_AGENT_STATE: agentState } }), listClaudeSessions: async () => [], claude: noClaude }),
    ],
  })
  const start = await svc.post('/v1/github/device/start', {})
  gh.state.tokenResponses.push({ access_token: 'gho_test', scope: 'repo' })
  await svc.post('/v1/github/device/poll', { deviceCode: start.body.deviceCode })
  const repo = await initRepo()
  git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git')
  return addProject(svc, repo)
}

const prs = async () => (await svc.get('/v1/github/prs')).body as Record<string, PullRequest>

async function session(worktree: Worktree): Promise<Session> {
  return (await svc.post(`/v1/worktrees/${worktree.id}/sessions`)).body as Session
}

test('a pull request opened during a Claude turn links when the turn completes', async () => {
  const project = await boot()
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const s = await session(feature)
  await turn(svc, s.id, 'echo hi')
  expect((await prs())[feature.id]).toBeUndefined()

  gh.state.pulls.set('acme/widgets', [{ number: 31, title: 'Made by Claude', state: 'open', head: feature.branch }])
  const before = gh.state.requests.length
  await turn(svc, s.id, 'echo opened a PR')
  await waitFor(async () => (await prs())[feature.id]?.number === 31)
  const asked = gh.state.requests.slice(before).find((r) => r.path.startsWith('/repos/acme/widgets/pulls'))!
  expect(asked.path).toContain(`head=acme%3A${feature.branch}`)
  const rows = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
  expect(rows.find((w) => w.id === feature.id)!.prNumber).toBe(31)
})

test('discovery after a turn ignores forks and ambiguous branches', async () => {
  const project = await boot()
  const forked = await createWorktree(svc, project, { name: 'forked' })
  const twice = await createWorktree(svc, project, { name: 'twice' })
  gh.state.pulls.set('acme/widgets', [
    { number: 40, title: 'One', state: 'open', head: twice.branch },
    { number: 41, title: 'Two', state: 'open', head: twice.branch },
    { number: 42, title: 'From a fork', state: 'open', head: forked.branch, headRepo: 'stranger/widgets' },
  ])
  const a = await session(forked)
  const b = await session(twice)
  await turn(svc, a.id, 'echo a')
  await turn(svc, b.id, 'echo b')
  await waitFor(async () => gh.state.requests.filter((r) => r.path.includes('head=')).length >= 2)
  await new Promise((r) => setTimeout(r, 100))
  expect(await prs()).toEqual({})
})
