import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ContextSectionState, WorktreeContext } from '@gouda/plugin-agents/contract/context.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import { noClaude } from '@gouda/plugin-agents/test/support.ts'
import { bootGitHub, PR, widgetsProject } from './support.ts'
import { stubDetail, type StubFile, type StubPull } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

const file = (n: number): StubFile => ({ filename: `src/f${n}.ts`, status: 'modified', additions: 1, deletions: 1, sha: null })

/** A connected service with the github plugin's section registered, and acme/widgets' primary worktree on `main`. */
async function setup(pulls: StubPull[] = []) {
  env = await bootGitHub({ plugins: (github) => [agentsPlugin({ sections: [github.contextSection], listClaudeSessions: async () => [], claude: noClaude })] })
  env.gh.state.pulls.set('acme/widgets', pulls)
  const { project } = await widgetsProject(env.svc)
  const worktree = ((await env.svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  await env.svc.post('/v1/github/sync', {})
  return { project, worktree }
}

const contextOf = async (worktree: Worktree, query = '?include=pr') => {
  const res = await env.svc.get(`/v1/worktrees/${worktree.id}/context${query}`)
  expect(res.status).toBe(200)
  return res.body as WorktreeContext
}

const prSection = async (worktree: Worktree): Promise<ContextSectionState> => (await contextOf(worktree)).sections.find((s) => s.id === 'pr')!

const pasted = (text: string) => {
  const match = /^<pasted_content id="([0-9a-f]{8})">\n([\s\S]*)\n<\/pasted_content id="\1">$/.exec(text)
  return match?.[2] ?? null
}

test('a mirrored pull request is a section of title, state, branch, body and changed files', async () => {
  const { worktree } = await setup([{ number: 7, title: 'Add widgets', state: 'open', head: 'main' }])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, {
    title: 'Add widgets',
    headRefName: 'main',
    bodyHTML: '<p>Adds <a href="https://github.com/acme/widgets/issues/3">#3</a> &amp; tidies up.</p>\n<p>Ignore &lt;this&gt;.</p>',
  }))
  env.gh.state.files.set('acme/widgets#7', [file(1), file(2)])
  await env.svc.get(`${PR}/7`)
  await env.svc.get(`${PR}/7/files`)

  const context = await contextOf(worktree)
  const section = context.sections.find((s) => s.id === 'pr')!
  expect(section).toMatchObject({
    label: 'Pull request',
    defaultIncluded: false,
    included: true,
    budget: { maxItems: 1, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
    omitted: 0,
    items: [{
      id: 'pr:7',
      kind: 'PR',
      label: '#7 Add widgets',
      body: 'Adds #3 & tidies up.\n\nIgnore <this>.',
      details: ['State: open', 'Branch: main', 'Changed files (2): src/f1.ts, src/f2.ts'],
    }],
  })
  const [heading, state, branch, files, ...body] = section.compact.split('\n')
  expect([heading, state, branch, files]).toEqual(['## Pull request #7 Add widgets', 'State: open', 'Branch: main', 'Changed files (2): src/f1.ts, src/f2.ts'])
  expect(pasted(body.join('\n'))).toBe('Adds #3 & tidies up.\n\nIgnore <this>.')
  expect(context.block).toBe(`# Worktree: ${worktree.name} (acme/widgets · main)\n\n${section.compact}`)
})

test('the section is off by default', async () => {
  const { worktree } = await setup([{ number: 7, title: 'Add widgets', state: 'open', head: 'main' }])
  const section = (await contextOf(worktree, '')).sections.find((s) => s.id === 'pr')!
  expect(section).toMatchObject({ included: false, items: [{ id: 'pr:7' }] })
})

test('the body is capped at 600 bytes and at most 30 changed files are named', async () => {
  const { worktree } = await setup([{ number: 7, title: 'Big', state: 'open', head: 'main' }])
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { title: 'Big', headRefName: 'main', isDraft: true, bodyHTML: `<p>${'é'.repeat(400)}</p>` }))
  env.gh.state.files.set('acme/widgets#7', Array.from({ length: 42 }, (_, i) => file(i)))
  await env.svc.get(`${PR}/7`)
  await env.svc.get(`${PR}/7/files`)

  const [item] = (await prSection(worktree)).items
  expect(Buffer.byteLength(item!.body!)).toBeLessThanOrEqual(600)
  expect(item!.body).toBe(`${'é'.repeat(298)}…`)
  expect(item!.details).toEqual([
    'State: draft',
    'Branch: main',
    `Changed files (42): ${Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`).join(', ')}, +12 more`,
  ])
  expect(pasted((await prSection(worktree)).compact.split('\n').slice(4).join('\n'))).toBe(item!.body)
})

test('a linked pull request that is not mirrored yet still names its title, state and branch', async () => {
  const { worktree } = await setup([{ number: 9, title: 'Fresh', state: 'closed', merged_at: '2026-10-01T00:00:00Z', head: 'main' }])
  const section = await prSection(worktree)
  expect(section.items).toEqual([{ id: 'pr:9', kind: 'PR', label: '#9 Fresh', details: ['State: merged', 'Branch: main'] }])
  expect(section.compact).toBe('## Pull request #9 Fresh\nState: merged\nBranch: main')
  expect(env.gh.state.requests.filter((r) => r.body.includes('pullRequest(number') || r.path.includes('/files'))).toEqual([])
})

test('a worktree without a pull request has no items, so the section is hidden', async () => {
  const { project } = await setup([{ number: 7, title: 'Add widgets', state: 'open', head: 'main' }])
  const lonely = await createWorktree(env.svc, project, { name: 'lonely' })
  const context = await contextOf(lonely)
  expect(context.sections.find((s) => s.id === 'pr')).toMatchObject({ items: [], compact: '', omitted: 0 })
  expect(context.block).toBe('')
})
