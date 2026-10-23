import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { AgentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { bootWithAgents, callAskedTool, callTool, newSession } from '@gouda/plugin-agents/test/support.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { ProjectStacks } from '../src/contract.ts'
import { githubPlugin } from '../src/server/plugin.ts'
import { buildStack, fakeGhStack, git, status, subjects } from './stack-support.ts'
import { stubDetail, stubGitHub } from './stub-github.ts'
import { connectGitHub, widgetsProject } from './support.ts'

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

const comment = (id: string, login: string, html: string) => ({ id, databaseId: 41, author: { login }, bodyHTML: html, createdAt: '2026-10-02T00:00:00Z' })

/**
 * A connected service whose agents have the github plugin's tools, a stack of one › two › three on acme/widgets with
 * pull requests #1 to #3, three checked out in one worktree and two in another, and a session in three's.
 */
async function boot() {
  const gh = await stubGitHub()
  const calls: string[][] = []
  let agents: AgentsPlugin | undefined
  const github = githubPlugin({ apiBase: gh.base, webBase: gh.base, clientId: 'client-xyz', syncIntervalMs: 0, stacksWatchMs: 20, ghStack: fakeGhStack(calls), busy: () => [agents!.busy] })
  const { svc } = await bootWithAgents({ tools: github.agentTools, plugins: (made) => ((agents = made), [github]) })
  close = async () => {
    await svc.close()
    await gh.close()
  }
  await connectGitHub(svc, gh)
  const { repo, project } = await widgetsProject(svc)
  buildStack(repo)
  gh.state.pulls.set('acme/widgets', [1, 2, 3].map((number) => ({ number, title: `Pull ${number}`, state: 'open' as const, head: ['one', 'two', 'three'][number - 1]! })))
  gh.state.details.set('acme/widgets#1', stubDetail(1, { title: 'Seed the ledger', headRefName: 'one', body: 'Seeds **every** account.', bodyHTML: '<p>Seeds <strong>every</strong> account.</p>' }))
  gh.state.details.set('acme/widgets#2', stubDetail(2, {
    title: 'Compare runs', headRefName: 'two', baseRefName: 'one', isDraft: true,
    reviewThreads: [
      { id: 'T_1', isResolved: false, path: 'two.txt', line: 1, diffSide: 'RIGHT', comments: [comment('TC_1', 'bo', '<p>Rename this.</p>')] },
      { id: 'T_2', isResolved: true, path: 'two.txt', line: 1, diffSide: 'RIGHT', comments: [comment('TC_2', 'bo', '<p>Done.</p>')] },
    ],
  }))
  gh.state.details.set('acme/widgets#3', stubDetail(3, { title: 'Check it end to end', headRefName: 'three', baseRefName: 'two' }))
  await waitFor(async () => ((await svc.get('/v1/github/stacks')).body as ProjectStacks)[project.id])
  const home = await createWorktree(svc, project, { kind: 'branch', branch: 'three' })
  await createWorktree(svc, project, { kind: 'branch', branch: 'two' })
  await svc.post('/v1/github/sync', {})
  return { svc, gh, repo, project, home, calls, session: await newSession(svc, home) }
}

test('the stack overview gives each branch bottom first, with its pull request and what it adds on the one below', async () => {
  const { svc, session } = await boot()

  const call = await callTool(svc, session.id, 'stack_overview')

  expect(call).toMatchObject({ status: 'completed', verb: 'read', subject: 'the stack' })
  const [header, members, guidance] = call.output!.split('\n\n')
  expect(header).toBe('three is on a gh stack of 3 open branches into main. Each branch builds on the one below it and holds what its own pull request is about. Bottom first:')
  expect(members).toBe([
    '1. one, #1 Seed the ledger: open',
    '   Description: Seeds **every** account.',
    '   Commits: one',
    '   Files (1): one.txt',
    '2. two, #2 Compare runs: draft, 1 open review thread',
    '   Commits: two',
    '   Files (1): two.txt',
    '3. three (this worktree), #3 Check it end to end: open',
    '   Commits: three',
    '   Files (1): three.txt',
  ].join('\n'))
  expect(guidance).toContain('commit it there with stack_commit')
})

test('the pull request tools read and answer another pull request on the stack by its number, and no other', async () => {
  const { svc, session } = await boot()

  const comments = await callTool(svc, session.id, 'pr_review_comments', { pr: 2 })
  expect(comments).toMatchObject({ status: 'completed', subject: 'review comments on PR #2' })
  expect(comments.output).toContain('Review comments on pull request #2.')
  expect(comments.output).toContain('bo (comment TC_1): Rename this.')
  expect((await callTool(svc, session.id, 'pr_overview')).output).toContain('Pull request #3: Check it end to end')

  const { request, call } = await callAskedTool(svc, session.id, 'pr_reply', { pr: 2, threadId: 'T_1', body: 'Renamed.' }, 'allow')
  expect(request).toMatchObject({ title: 'Reply on two.txt:1', body: 'Pull request: #2\n\nRenamed.' })
  expect(call).toMatchObject({ status: 'completed', output: 'Replied on two.txt:1 in pull request #2.' })

  expect(await callTool(svc, session.id, 'pr_overview', { pr: 99 })).toMatchObject({
    status: 'failed', output: "#99 isn't on this worktree's gh stack. stack_overview lists the pull requests that are.",
  })
})

test('stack_commit puts just the named files on a lower branch, by branch or number, while Claude is working in the worktree', async () => {
  const { svc, repo, home, session } = await boot()
  writeFileSync(join(home.path, 'one.txt'), 'one, fixed\n')
  writeFileSync(join(home.path, 'three.txt'), 'three, edited\n')

  const call = await callTool(svc, session.id, 'stack_commit', { branch: '#1', message: 'Fix one', paths: ['one.txt'] })

  expect(call).toMatchObject({ status: 'completed', verb: 'committed', subject: 'to #1', output: 'Committed to one, and restacked the branches above it.' })
  expect(subjects(repo, 'three')).toEqual(['three', 'two', 'Fix one', 'one'])
  expect(git(repo, 'show', '--format=', '--name-only', 'one')).toBe('one.txt')
  expect(status(home.path)).toBe(' M three.txt')

  expect(await callTool(svc, session.id, 'stack_commit', { branch: 'three', message: 'Own', paths: ['three.txt'] })).toMatchObject({
    status: 'failed', output: 'three isn’t a branch below three on its stack.',
  })
})

test('stack_push asks first, naming the branches, then pushes them all', async () => {
  const { svc, session, calls } = await boot()

  const { request, call } = await callAskedTool(svc, session.id, 'stack_push', {}, 'allow')

  expect(JSON.stringify(request)).toContain('one, two, three')
  expect(call).toMatchObject({ status: 'completed', output: 'Pushed the stack.' })
  expect(calls).toEqual([['push', '--remote', 'origin']])
})

test('stack_measure runs the project’s measure command on each branch and gives the medians, picking out the biggest move', async () => {
  const { svc, project, session } = await boot()
  expect(await callTool(svc, session.id, 'stack_measure')).toMatchObject({ status: 'failed', output: 'Set a measure command in Project settings › Stacks first.' })
  await svc.put(`/v1/projects/${project.id}/stack-measure`, { command: 'case {branch} in one) echo 100;; two) echo 120;; three) echo 400;; esac', unit: 'ms', samples: 3, badgeId: null })

  const call = await callTool(svc, session.id, 'stack_measure', { samples: 2 })

  expect(call).toMatchObject({ status: 'completed', verb: 'measured', subject: 'the stack' })
  expect(call.output).toBe([
    'Measured `case {branch} in one) echo 100;; two) echo 120;; three) echo 400;; esac`: a warm-up, then 2 samples of each branch, in ms.',
    'Medians, bottom first:',
    '1. one (#1): 100',
    '2. two (#2): 120, +20 (+20%) on one',
    '3. three (#3): 400, +280 (+233%) on two. The biggest change.',
  ].join('\n'))
})
