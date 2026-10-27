import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { newSession, prompt, promptsReceived } from '@gouda/plugin-agents/test/support.ts'
import type { SourceConnection, SourceLink, SourceSeed } from '@gouda/plugin-sources/contract.ts'
import { bootLinear, connectLinear, linearProject, mapScopes } from './support.ts'
import { stubIssue, type StubIssue } from './stub-linear.ts'

let booted: Awaited<ReturnType<typeof bootLinear>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

const LOGIN = stubIssue({ identifier: 'ENG-42', title: 'Fix login', branchName: 'ada/eng-42-fix-login', url: 'https://linear.app/acme/issue/ENG-42/fix-login' })

const boot = async (issues: StubIssue[] = [LOGIN], options: { agents?: boolean } = {}) => {
  booted = await bootLinear(options)
  booted.linear.state.workspaces.set('lin_api_acme', { teams: [{ id: 't-eng', name: 'Engineering' }], projects: [], issues })
  const { svc } = booted
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  await mapScopes(svc, project, conn, ['team:t-eng'])
  return { ...booted, conn, project }
}

const detailRequests = () => booted!.linear.state.requests.filter((r) => /^\s*query IssueDetail\b/.test(r.query))
const start = (project: Project, conn: SourceConnection, identifier: string, body: Record<string, unknown> = {}) =>
  booted!.svc.post(`/v1/projects/${project.id}/sources/linear/items/${identifier}/worktree?connection=${conn.id}`, body)
const links = async (worktreeId: string) => (await booted!.svc.get(`/v1/worktrees/${worktreeId}/links`)).body as SourceLink[]
const ready = (worktree: Worktree) => waitFor(async () => {
  const found = ((await booted!.svc.get(`/v1/worktrees?projectId=${worktree.projectId}`)).body as Worktree[]).find((w) => w.id === worktree.id)
  return found && found.provisioning?.status !== 'running' ? found : null
})

test("an issue's seed names its worktree for it, on Linear's branch name, with the prompt that starts Claude", async () => {
  const { svc, conn, project } = await boot()
  const res = await svc.get(`/v1/projects/${project.id}/sources/linear/items/ENG-42/seed?connection=${conn.id}`)
  expect(res.status).toBe(200)
  expect(res.body).toEqual({
    name: 'ENG-42 Fix login',
    branch: 'ada/eng-42-fix-login',
    prompt: 'Work on Linear issue ENG-42. Its details are in your context; read more with issue_detail.',
  } satisfies SourceSeed)
})

test("starting a worktree from an issue puts it on Linear's branch name, marks it as made for the issue, links it and keeps the detail", async () => {
  const { conn, project } = await boot()
  const res = await start(project, conn, 'ENG-42')
  expect(res.status).toBe(201)
  const worktree = res.body as Worktree
  expect(worktree).toMatchObject({ name: 'ENG-42 Fix login', branch: 'ada/eng-42-fix-login', origin: { kind: 'issue', provider: 'linear', identifier: 'ENG-42' } })
  expect((await ready(worktree)).provisioning).toBeNull()
  expect(await links(worktree.id)).toEqual([{
    worktreeId: worktree.id, provider: 'linear', connectionId: conn.id, identifier: 'ENG-42', title: 'Fix login', url: LOGIN.url, linkedAt: expect.any(Number),
  }])

  const before = detailRequests().length
  expect((await booted!.svc.get(`/v1/sources/linear/items/ENG-42?connection=${conn.id}`)).status).toBe(200)
  expect(detailRequests()).toHaveLength(before)
})

test('a branch name Gouda would refuse is derived from the name instead, and a typed name, branch and base win', async () => {
  const { conn, project } = await boot([{ ...LOGIN, branchName: 'ada/eng-42..fix login' }])
  const derived = (await start(project, conn, 'ENG-42')).body as Worktree
  expect(derived.branch).toBe('eng-42-fix-login')
  await ready(derived)
  await booted!.svc.post(`/v1/worktrees/${derived.id}/archive`)

  const typed = await start(project, conn, 'ENG-42', { name: 'Login fix', branch: 'fix/login', base: 'main' })
  expect(typed.status).toBe(201)
  expect(typed.body).toMatchObject({ name: 'Login fix', branch: 'fix/login' })
})

test('an issue a live worktree already links is refused with that worktree, and one only an archived worktree links starts again', async () => {
  const { svc, conn, project } = await boot()
  const first = (await start(project, conn, 'ENG-42')).body as Worktree
  await ready(first)

  const again = await start(project, conn, 'ENG-42')
  expect(again.status).toBe(409)
  expect(again.body).toMatchObject({ error: 'item_has_worktree', worktreeId: first.id })

  expect((await svc.post(`/v1/worktrees/${first.id}/archive`)).status).toBe(200)
  expect((await start(project, conn, 'ENG-42')).status).toBe(201)
})

test('links are kept when a worktree is archived and restored, and dropped when it is deleted', async () => {
  const { svc, conn, project } = await boot()
  const worktree = (await start(project, conn, 'ENG-42')).body as Worktree
  await ready(worktree)

  await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  expect(await links(worktree.id)).toHaveLength(1)
  await svc.post(`/v1/worktrees/${worktree.id}/restore`)
  expect(await links(worktree.id)).toHaveLength(1)

  await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  expect((await svc.del(`/v1/worktrees/${worktree.id}`)).status).toBe(204)
  expect(await links(worktree.id)).toEqual([])
  const fresh = (await start(project, conn, 'ENG-42')).body as Worktree
  expect(await links(fresh.id)).toHaveLength(1)
})

test('an issue links to an existing worktree and unlinks from it, saying so on the bus and in every worktree’s links', async () => {
  const { svc, conn, project } = await boot([LOGIN, stubIssue({ identifier: 'ENG-7', title: 'Tidy footer' })])
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const events = await svc.events()

  const linked = await svc.post(`/v1/worktrees/${worktree.id}/links`, { provider: 'linear', connectionId: conn.id, identifier: 'ENG-7' })
  expect(linked.status).toBe(201)
  expect((linked.body as SourceLink[]).map((l) => [l.identifier, l.title])).toEqual([['ENG-7', 'Tidy footer']])
  expect((await events.next((m) => m.channel === 'sources:links')).payload).toEqual({ worktreeId: worktree.id, links: linked.body })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/links`, { provider: 'linear', connectionId: conn.id, identifier: 'ENG-7' })).status).toBe(201)
  expect(await links(worktree.id)).toHaveLength(1)
  expect((await svc.get('/v1/sources/links')).body).toEqual(linked.body)

  const gone = await svc.del(`/v1/worktrees/${worktree.id}/links?provider=linear&connection=${conn.id}&identifier=ENG-7`)
  expect(gone.status).toBe(200)
  expect(gone.body).toEqual([])
  expect((await svc.get('/v1/sources/links')).body).toEqual([])
  events.close()

  expect((await svc.post(`/v1/worktrees/${worktree.id}/links`, { provider: 'linear', connectionId: conn.id, identifier: 'ENG-404' })).status).toBe(404)
})

test("an issue in a connection the project doesn't map can't start a worktree there", async () => {
  const { svc, conn } = await boot()
  const other = await linearProject(svc)
  const res = await start(other, conn, 'ENG-42')
  expect(res.status).toBe(404)
  expect(detailRequests()).toEqual([])
})

test('an issue in a team or project the project doesn’t map can’t be seeded, started or linked, while one in a mapped project can', async () => {
  const OPS = stubIssue({ identifier: 'OPS-7', title: 'Rotate keys' })
  const SITE = stubIssue({ identifier: 'OPS-8', title: 'Site copy', project: { id: 'p-web', name: 'Website' } })
  const { svc, conn, project } = await boot([LOGIN, OPS, SITE])
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const refused = { error: 'not_in_project', message: "That item isn't in the teams or projects this project shows." }

  expect((await svc.get(`/v1/projects/${project.id}/sources/linear/items/OPS-7/seed?connection=${conn.id}`)).body).toEqual(refused)
  expect((await start(project, conn, 'OPS-7')).body).toEqual(refused)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/links`, { provider: 'linear', connectionId: conn.id, identifier: 'OPS-7' })).body).toEqual(refused)
  expect((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body).toHaveLength(1)
  expect(await links(worktree.id)).toEqual([])

  await mapScopes(svc, project, conn, ['p-web'])
  expect((await svc.post(`/v1/worktrees/${worktree.id}/links`, { provider: 'linear', connectionId: conn.id, identifier: 'OPS-8' })).status).toBe(201)
})

test('the seeded prompt reaches Claude in a session started once the worktree is ready', async () => {
  const { svc, conn, project, agentState } = await boot([LOGIN], { agents: true })
  const seed = (await svc.get(`/v1/projects/${project.id}/sources/linear/items/ENG-42/seed?connection=${conn.id}`)).body as SourceSeed
  const worktree = await ready((await start(project, conn, 'ENG-42')).body as Worktree)
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, seed.prompt)
  await waitFor(async () => promptsReceived(agentState!).length > 0)
  expect(promptsReceived(agentState!).map((p) => p.text)).toEqual(['Work on Linear issue ENG-42. Its details are in your context; read more with issue_detail.'])
})
