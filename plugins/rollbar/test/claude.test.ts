import { DatabaseSync } from 'node:sqlite'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { ContextSectionState, WorktreeContext } from '@gouda/plugin-agents/contract/context.ts'
import { pastedContent } from '@gouda/plugin-agents/server/context.ts'
import { callTool, newSession, prompt, promptsReceived, sessionStarts, transcript, turn } from '@gouda/plugin-agents/test/support.ts'
import type { SourceConnection, SourceLink, SourceSeed } from '@gouda/plugin-sources/contract.ts'
import { TOKEN, TRACE_INSTANCE } from './fixtures.ts'
import { bootRollbar, connectRollbar, errorPath, mapConnections, rollbarProject } from './support.ts'

let booted: Awaited<ReturnType<typeof bootRollbar>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

const boot = async (options: Parameters<typeof bootRollbar>[0] = {}) => {
  booted = await bootRollbar({ agents: true, ...options })
  const { svc } = booted
  const conn = await connectRollbar(svc)
  const project = await rollbarProject(svc)
  await mapConnections(svc, project, conn)
  return { ...booted, conn, project }
}

const PROMPT = 'Investigate Rollbar error #142 and find the cause. The newest stack trace is in your context.'

const start = (project: Project, conn: SourceConnection, identifier: string, body: Record<string, unknown> = {}) =>
  booted!.svc.post(`/v1/projects/${project.id}/sources/rollbar/items/${encodeURIComponent(identifier)}/worktree?connection=${conn.id}`, body)
const ready = (worktree: Worktree) => waitFor(async () => {
  const found = ((await booted!.svc.get(`/v1/worktrees?projectId=${worktree.projectId}`)).body as Worktree[]).find((w) => w.id === worktree.id)
  return found && found.provisioning?.status !== 'running' ? found : null
})

/** The project's primary worktree, linked to `#142`. */
async function linkedWorktree(project: Project, conn: SourceConnection): Promise<Worktree> {
  const { svc } = booted!
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const res = await svc.post(`/v1/worktrees/${worktree.id}/links`, { provider: 'rollbar', connectionId: conn.id, identifier: '#142' })
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  return worktree
}

const issuesSection = async (worktree: Worktree): Promise<ContextSectionState> =>
  ((await booted!.svc.get(`/v1/worktrees/${worktree.id}/context`)).body as WorktreeContext).sections.find((s) => s.id === 'issues')!

const ERROR_TEXT = [
  '## Linked issues',
  '',
  '### #142 — TypeError: token is null',
  'Level: error',
  'Environment: production',
  'Occurrences: 1234',
  'Last seen: 2026-10-03T04:00:00.000Z',
  pastedContent('TypeError: token is null\n  at src/api/login.ts:31 in login\n  at src/auth/session.ts:84 in readSession'),
].join('\n')

test("an error's seed names its worktree after it, on a rollbar-<counter>-<slug> branch, with the prompt that starts Claude", async () => {
  const { svc, conn, project } = await boot()
  expect((await svc.get(errorPath(conn, '#142', '/seed').replace('/v1/', `/v1/projects/${project.id}/`))).body).toEqual({
    name: 'TypeError: token is null',
    branch: 'rollbar-142-typeerror-token-is-null',
    prompt: PROMPT,
  } satisfies SourceSeed)
})

test('starting a worktree from an error marks it as made for the error and links it, and a second start is refused', async () => {
  const { conn, project } = await boot()
  const res = await start(project, conn, '#142')
  expect(res.status).toBe(201)
  const worktree = res.body as Worktree
  expect(worktree).toMatchObject({ name: 'TypeError: token is null', branch: 'rollbar-142-typeerror-token-is-null', origin: { kind: 'issue', provider: 'rollbar', identifier: '#142' } })
  await ready(worktree)
  expect((await booted!.svc.get(`/v1/worktrees/${worktree.id}/links`)).body).toEqual([{
    worktreeId: worktree.id, provider: 'rollbar', connectionId: conn.id, identifier: '#142', title: 'TypeError: token is null', url: 'https://rollbar.com/item/9001/', linkedAt: expect.any(Number),
  }] satisfies SourceLink[])

  const again = await start(project, conn, '#142')
  expect(again.status).toBe(409)
  expect(again.body).toMatchObject({ error: 'item_has_worktree', worktreeId: worktree.id })
})

test('a long or wordless title still makes a safe branch', async () => {
  const { svc, conn, project, rollbar } = await boot()
  rollbar.state.projects.get(TOKEN)!.items.push(
    { id: 9100, counter: 8, title: `ReferenceError: ${'veryLongIdentifierName '.repeat(10)}` },
    { id: 9101, counter: 9, title: '!!! ??? ...' },
  )
  expect(((await svc.get(errorPath(conn, '#8', '/seed').replace('/v1/', `/v1/projects/${project.id}/`))).body as SourceSeed).branch).toBe('rollbar-8-referenceerror-verylongidentifiername-verylongiden')
  expect(((await svc.get(errorPath(conn, '#9', '/seed').replace('/v1/', `/v1/projects/${project.id}/`))).body as SourceSeed).branch).toBe('rollbar-9')
})

test('the seeded prompt reaches Claude in a session started once the worktree is ready', async () => {
  const { svc, conn, project, agentState } = await boot()
  const worktree = await ready((await start(project, conn, '#142')).body as Worktree)
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, PROMPT)
  await waitFor(async () => promptsReceived(agentState!).length > 0)
  expect(promptsReceived(agentState!).map((p) => p.text)).toEqual([PROMPT])
})

test("a linked error reaches Claude's context from Gouda's copy, with Rollbar stopped: its facts and the newest trace's in-project frames, wrapped", async () => {
  const { svc, conn, project, rollbar, agentState } = await boot()
  const worktree = await linkedWorktree(project, conn)
  await rollbar.close()

  const section = await issuesSection(worktree)
  expect(section.absent).toBeUndefined()
  expect(section.compact).toBe(ERROR_TEXT)

  await turn(svc, (await newSession(svc, worktree)).id, 'echo hi')
  expect(sessionStarts(agentState!).at(-1)?.meta?.systemPrompt?.append).toContain(ERROR_TEXT)
})

test('the context names at most ten in-project frames, those nearest the throw', async () => {
  const { conn, project, rollbar } = await boot()
  const trace = (TRACE_INSTANCE.data as any).body.trace
  trace.frames = Array.from({ length: 15 }, (_, i) => ({ filename: `src/f${i}.ts`, lineno: i + 1, in_app: true }))
  rollbar.state.projects.get(TOKEN)!.instances[9001] = [TRACE_INSTANCE]
  const worktree = await linkedWorktree(project, conn)
  const body = (await issuesSection(worktree)).items[0]!.body!
  expect(body.split('\n').slice(1)).toEqual(Array.from({ length: 10 }, (_, i) => `  at src/f${i + 5}.ts:${i + 6}`))
})

test('an error with no occurrences tells Claude its facts alone', async () => {
  const { conn, project, rollbar } = await boot()
  rollbar.state.projects.get(TOKEN)!.instances[9001] = []
  const worktree = await linkedWorktree(project, conn)
  const [item] = (await issuesSection(worktree)).items
  expect(item).toMatchObject({ label: '#142 — TypeError: token is null', details: expect.arrayContaining(['Level: error']) })
  expect(item!.body).toBeUndefined()
})

test('a linked error Gouda has no copy of makes the section absent, without asking Rollbar', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-rollbar-'))
  const { conn, project, rollbar } = await boot({ dataDir })
  const worktree = await linkedWorktree(project, conn)
  const db = new DatabaseSync(join(dataDir, 'sources.sqlite'))
  db.prepare('UPDATE items SET detail_json = NULL').run()
  db.close()
  const requests = rollbar.state.requests.length

  expect(await issuesSection(worktree)).toMatchObject({ compact: '', absent: { reason: "Gouda hasn't read 1 of the linked issues yet." } })
  expect(rollbar.state.requests).toHaveLength(requests)
})

test('linked_issues and issue_detail read the linked error from the cache, the trace included', async () => {
  const { svc, conn, project, rollbar } = await boot()
  const worktree = await linkedWorktree(project, conn)
  const session = await newSession(svc, worktree)
  const requests = rollbar.state.requests.length

  const listed = await callTool(svc, session.id, 'linked_issues')
  expect(JSON.parse(listed.output!)).toEqual([{
    provider: 'rollbar', identifier: '#142', title: 'TypeError: token is null', url: 'https://rollbar.com/item/9001/',
    details: ['Level: error', 'Environment: production', 'Occurrences: 1234', 'Last seen: 2026-10-03T04:00:00.000Z'],
  }])

  const detail = await callTool(svc, session.id, 'issue_detail', { identifier: '#142' })
  expect(detail).toMatchObject({ status: 'completed', title: 'Read issue #142' })
  expect(JSON.parse(detail.output!)).toMatchObject({ provider: 'rollbar', identifier: '#142', detail: { newest: { exceptionClass: 'TypeError', frames: expect.any(Array) } } })
  expect(rollbar.state.requests).toHaveLength(requests)
})

test('issue_comment is refused, unasked, for a linked Rollbar error', async () => {
  const { svc, conn, project, rollbar } = await boot()
  const worktree = await linkedWorktree(project, conn)
  const session = await newSession(svc, worktree)

  const call = await callTool(svc, session.id, 'issue_comment', { identifier: '#142', body: 'Fixed' })
  expect(call).toMatchObject({ status: 'failed', output: "Gouda can't comment on Rollbar items." })
  expect((await transcript(svc, session.id)).some((e) => e.type === 'request')).toBe(false)
  expect(rollbar.state.requests.every((r) => !r.path.includes('comment'))).toBe(true)
  expect((await svc.post(`${errorPath(conn, '#142', '/comments')}`, { body: 'Fixed' })).body).toMatchObject({ error: 'comments_unsupported' })
})
