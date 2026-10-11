import { afterAll, afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import { bootWithAgents, callTool, newSession } from '@gouda/plugin-agents/test/support.ts'
import { githubPlugin } from '../src/server/plugin.ts'
import { textVersion } from '../src/server/writes.ts'
import { connectGitHub, widgetsProject, type StubGitHub } from './support.ts'
import { stubDetail, stubGitHub, type StubContext, type StubDetail, type StubPull, type StubThread } from './stub-github.ts'

const OPEN: StubPull = { number: 7, title: 'Add widgets', state: 'open', head: 'main' }

/** A connected service whose agents have the github plugin's tools, and a session on acme/widgets' primary worktree, on `main`. */
async function boot(pulls: StubPull[]) {
  const gh = await stubGitHub()
  const github = githubPlugin({ apiBase: gh.base, webBase: gh.base, clientId: 'client-xyz', syncIntervalMs: 0 })
  const { svc } = await bootWithAgents({ tools: github.agentTools, plugins: [github] })
  await connectGitHub(svc, gh)
  gh.state.pulls.set('acme/widgets', pulls)
  const { project } = await widgetsProject(svc)
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await svc.post('/v1/github/sync', {})
  const close = async () => {
    await svc.close()
    await gh.close()
  }
  return { svc, gh, project, worktree, session: await newSession(svc, worktree), close }
}

let shared: Awaited<ReturnType<typeof boot>> | undefined
let own: Awaited<ReturnType<typeof boot>> | undefined
afterEach(async () => {
  await own?.close()
  own = undefined
})
afterAll(async () => shared?.close())

/**
 * The service most tests share, linked to pull request #7, with GitHub knowing nothing about it yet.
 * Every read the tools make is forced, so a test sees only what it gives GitHub.
 */
async function setup() {
  shared ??= await boot([OPEN])
  const { state } = shared.gh
  state.details.clear()
  state.files.clear()
  state.changedFiles.clear()
  state.failures.length = 0
  return shared
}

/** A service of the test's own, with `pulls` open on GitHub and nothing mirrored. */
async function setupAlone(pulls: StubPull[] = [OPEN]) {
  own = await boot(pulls)
  return own
}

const pull = (stub: StubGitHub, extra: Partial<StubDetail> = {}) =>
  stub.state.details.set('acme/widgets#7', stubDetail(7, { title: 'Add widgets', headRefName: 'main', ...extra }))

const checkRun = (name: string, conclusion: string | null, status = 'COMPLETED'): StubContext => ({
  __typename: 'CheckRun', id: `K_${name}`, name, status, conclusion, detailsUrl: `https://ci/${name}`, checkSuite: { workflowRun: { databaseId: 55 } },
})

const comment = (id: string, login: string, html: string) => ({ id, databaseId: null, author: { login }, bodyHTML: html, createdAt: '2026-10-02T00:00:00Z' })
const thread = (id: string, path: string, line: number | null, resolved: boolean, comments: StubThread['comments']): StubThread =>
  ({ id, isResolved: resolved, path, line, diffSide: 'RIGHT', comments })

test('without a linked pull request, each tool says so plainly', async () => {
  const { svc, session } = await setupAlone([])
  for (const [tool, input] of [['pr_overview', {}], ['pr_checks', {}], ['pr_review_comments', {}], ['pr_changed_files', { path: 'src/a.ts' }]] as const) {
    expect(await callTool(svc, session.id, tool, input)).toMatchObject({ status: 'completed', output: 'No pull request is linked to this worktree.' })
  }
})

test('another worktree’s pull request is out of reach', async () => {
  const { svc, gh, project, session } = await setupAlone([{ number: 7, title: 'Elsewhere', state: 'open', head: 'other' }])
  const other = await createWorktree(svc, project, { name: 'other' })
  await svc.post('/v1/github/sync', {})
  expect(Object.keys((await svc.get('/v1/github/prs')).body)).toEqual([other.id])
  pull(gh, { headRefName: 'other' })
  expect((await callTool(svc, session.id, 'pr_overview')).output).toBe('No pull request is linked to this worktree.')
})

test('the overview has title, number, URL, state, branches, author, review decision and the markdown body', async () => {
  const { svc, gh, session } = await setup()
  pull(gh, {
    isDraft: true,
    baseRefName: 'trunk',
    reviewDecision: 'CHANGES_REQUESTED',
    body: 'Adds #3 & **tidies** up.\r\n\r\nThen more.',
    bodyHTML: '<p>Adds <a href="https://github.com/acme/widgets/issues/3">#3</a> &amp; <strong>tidies</strong> up.</p>\n<p>Then more.</p>',
  })

  const call = await callTool(svc, session.id, 'pr_overview')
  expect(call).toMatchObject({ status: 'completed', title: 'Read pull request', verb: 'read', subject: 'pull request' })
  expect(call.output).toBe([
    'Pull request #7: Add widgets',
    'https://github.com/acme/widgets/pull/7',
    'State: open, draft',
    'Branch: main into trunk',
    'Author: octocat',
    'Review decision: changes requested',
    'Merge state: clean',
    `Edit version: ${textVersion({ title: 'Add widgets', body: 'Adds #3 & **tidies** up.\r\n\r\nThen more.' })}`,
    '',
    'Adds #3 & **tidies** up.\n\nThen more.',
  ].join('\n'))
})

test('the overview reads GitHub afresh, and says when there is no description or decision', async () => {
  const { svc, gh, session } = await setup()
  pull(gh)
  await callTool(svc, session.id, 'pr_overview')
  gh.state.details.get('acme/widgets#7')!.state = 'MERGED'

  expect((await callTool(svc, session.id, 'pr_overview')).output).toBe([
    'Pull request #7: Add widgets',
    'https://github.com/acme/widgets/pull/7',
    'State: merged',
    'Branch: main into main',
    'Author: octocat',
    'Merge state: clean',
    `Edit version: ${textVersion({ title: 'Add widgets', body: null })}`,
    '',
    'No description.',
  ].join('\n'))
})

test('checks call out the failed and pending ones before those that passed', async () => {
  const { svc, gh, session } = await setup()
  pull(gh, { headRefOid: 'abc1234def', checks: [checkRun('lint', 'SUCCESS'), checkRun('test', 'FAILURE'), checkRun('e2e', null, 'IN_PROGRESS'), checkRun('docs', 'SKIPPED')] })

  const call = await callTool(svc, session.id, 'pr_checks')
  expect(call).toMatchObject({ status: 'completed', title: 'Checked PR checks', verb: 'checked', subject: 'PR checks' })
  expect(call.output).toBe([
    'Pull request #7 has 4 checks on abc1234: 1 failed, 1 pending.',
    '',
    'Failed:',
    '- test: FAILURE (https://ci/test)',
    '',
    'Pending:',
    '- e2e: IN_PROGRESS (https://ci/e2e)',
    '',
    'Passed:',
    '- lint: SUCCESS (https://ci/lint)',
    '- docs: SKIPPED (https://ci/docs)',
  ].join('\n'))
})

test('green checks read as green, and no checks is not the same', async () => {
  const { svc, gh, session } = await setup()
  pull(gh, { checks: [checkRun('lint', 'SUCCESS')] })
  expect((await callTool(svc, session.id, 'pr_checks')).output).toBe('Pull request #7 has 1 check on abc123, all green.\n\nPassed:\n- lint: SUCCESS (https://ci/lint)')

  gh.state.details.get('acme/widgets#7')!.checks = []
  expect((await callTool(svc, session.id, 'pr_checks')).output).toBe("Pull request #7 has no checks yet. That isn't the same as green.")
})

test('review comments show reviews, open threads with file, line and ids, and the conversation', async () => {
  const { svc, gh, session } = await setup()
  pull(gh, {
    reviews: [
      { id: 'R_1', author: { login: 'bo' }, state: 'CHANGES_REQUESTED', bodyHTML: '<p>A few things.</p>', submittedAt: '2026-10-02T00:00:00Z' },
      { id: 'R_2', author: { login: 'bo' }, state: 'COMMENTED', bodyHTML: '', submittedAt: '2026-10-02T00:00:00Z' },
      { id: 'R_3', author: { login: 'al' }, state: 'APPROVED', bodyHTML: '', submittedAt: '2026-10-03T00:00:00Z' },
    ],
    reviewThreads: [
      thread('T_1', 'src/a.ts', 4, false, [comment('TC_1', 'bo', '<p>Rename this.</p>'), comment('TC_2', 'octocat', '<p>Which way?</p><p>Say.</p>')]),
      thread('T_2', 'src/b.ts', 9, true, [comment('TC_3', 'bo', '<p>Typo</p>')]),
      thread('T_3', 'src/c.ts', null, false, [comment('TC_4', 'al', '<p>Outdated?</p>')]),
    ],
    comments: [comment('IC_1', 'carol', '<p>Looks good</p>')],
  })

  const call = await callTool(svc, session.id, 'pr_review_comments')
  expect(call).toMatchObject({ status: 'completed', title: 'Read review comments', verb: 'read', subject: 'review comments' })
  expect(call.output).toBe([
    'Review comments on pull request #7.',
    '',
    'Reviews:',
    '- bo, changes requested: A few things.',
    '- al, approved',
    '',
    'Open threads:',
    '- src/a.ts:4 (thread T_1)',
    '  bo (comment TC_1): Rename this.',
    '  octocat (comment TC_2): Which way?',
    '    Say.',
    '- src/c.ts (thread T_3)',
    '  al (comment TC_4): Outdated?',
    '1 resolved thread is left out; ask with includeResolved to see it.',
    '',
    'Conversation:',
    '- carol: Looks good',
  ].join('\n'))

  const resolved = await callTool(svc, session.id, 'pr_review_comments', { includeResolved: true })
  expect(resolved.output).toContain('Resolved threads:\n- src/b.ts:9 (thread T_2)\n  bo (comment TC_3): Typo')
  expect(resolved.output).not.toContain('left out')
})

test('a pull request nobody has commented on says so', async () => {
  const { svc, gh, session } = await setup()
  pull(gh)
  expect((await callTool(svc, session.id, 'pr_review_comments')).output).toBe('Pull request #7 has no reviews or comments yet.')
})

test('changed files list additions and deletions, and a path returns that file’s patch', async () => {
  const { svc, gh, session } = await setup()
  pull(gh)
  gh.state.files.set('acme/widgets#7', [
    { filename: 'src/a.ts', status: 'modified', additions: 10, deletions: 2, sha: null, patch: '@@ -1 +1 @@\n-old\n+new' },
    { filename: 'img.png', status: 'added', additions: 0, deletions: 0, sha: null },
  ])

  const listed = await callTool(svc, session.id, 'pr_changed_files')
  expect(listed).toMatchObject({ status: 'completed', title: 'Read changed files', verb: 'read', subject: 'changed files' })
  expect(listed.output).toBe('Pull request #7 changes 2 files (+10 -2):\n- src/a.ts: modified, +10 -2\n- img.png: added, +0 -0')

  const patch = await callTool(svc, session.id, 'pr_changed_files', { path: 'src/a.ts' })
  expect(patch).toMatchObject({ status: 'completed', title: 'Read PR diff of src/a.ts', subject: 'PR diff of src/a.ts' })
  expect(patch.output).toBe('src/a.ts: modified, +10 -2\n\n@@ -1 +1 @@\n-old\n+new')

  expect((await callTool(svc, session.id, 'pr_changed_files', { path: 'img.png' })).output)
    .toBe('img.png: added, +0 -0\n\nGitHub has no patch for this file. It may be binary or too large.')
  expect(await callTool(svc, session.id, 'pr_changed_files', { path: 'src/z.ts' })).toMatchObject({ status: 'failed', output: "Pull request #7 doesn't change src/z.ts." })
})

test('changed files read GitHub afresh', async () => {
  const { svc, gh, session } = await setup()
  pull(gh)
  gh.state.files.set('acme/widgets#7', [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, sha: null }])
  await callTool(svc, session.id, 'pr_changed_files')
  gh.state.files.set('acme/widgets#7', [{ filename: 'src/b.ts', status: 'added', additions: 3, deletions: 0, sha: null }])

  expect((await callTool(svc, session.id, 'pr_changed_files')).output).toBe('Pull request #7 changes 1 file (+3 -0):\n- src/b.ts: added, +3 -0')
})

test('a list GitHub capped says it is incomplete', async () => {
  const { svc, gh, session } = await setup()
  pull(gh)
  gh.state.files.set('acme/widgets#7', Array.from({ length: 3001 }, (_, i) => ({ filename: `f${i}`, status: 'modified', additions: 1, deletions: 0, sha: null })))
  gh.state.changedFiles.set('acme/widgets#7', 3001)
  const output = (await callTool(svc, session.id, 'pr_changed_files')).output!
  expect(output.split('\n')[0]).toBe('Pull request #7 changes 3000 files (+3000 -0):')
  expect(output.split('\n').at(-1)).toBe('GitHub lists only the first 3000 of 3001 files.')
})

test('GitHub failing reads as a sentence, even with an earlier read to hand', async () => {
  const { svc, gh, session } = await setupAlone()
  gh.state.failures.push({ path: '/graphql', status: 502 })
  expect(await callTool(svc, session.id, 'pr_overview')).toMatchObject({ status: 'failed', output: "GitHub couldn't be reached. Try again shortly." })

  pull(gh)
  expect(await callTool(svc, session.id, 'pr_overview')).toMatchObject({ status: 'completed' })
  gh.state.failures.push({ path: '/graphql', status: 502 })
  expect(await callTool(svc, session.id, 'pr_overview')).toMatchObject({ status: 'failed', output: "GitHub couldn't be reached. Try again shortly." })
})
