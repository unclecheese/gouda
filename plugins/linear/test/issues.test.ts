import { DatabaseSync } from 'node:sqlite'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { ProjectSource, SourceConnection, SourceItemList } from '@gouda/plugin-sources/contract.ts'
import { bootLinear, connectLinear, linearProject, mapScopes } from './support.ts'
import { stubIssue, type StubWorkspace } from './stub-linear.ts'

let booted: Awaited<ReturnType<typeof bootLinear>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

const ACME: StubWorkspace = {
  teams: [{ id: 't-eng', name: 'Engineering' }, { id: 't-des', name: 'Design' }],
  projects: [{ id: 'p-web', name: 'Website' }],
  issues: [],
}

const boot = async (options: Parameters<typeof bootLinear>[0] = {}) => {
  booted = await bootLinear(options)
  booted.linear.state.workspaces.set('lin_api_acme', structuredClone(ACME))
  booted.linear.state.keys.set('lin_api_globex', { name: 'Ada L', organization: { name: 'Globex' } })
  booted.linear.state.workspaces.set('lin_api_globex', { teams: [{ id: 'g-eng', name: 'Engineering' }], projects: [], issues: [] })
  return booted
}

const issueRequests = () => booted!.linear.state.requests.filter((r) => /^\s*query Issues\b/.test(r.query))
const items = (projectId: string, q?: string) =>
  booted!.svc.get(`/v1/projects/${projectId}/sources/linear/items${q === undefined ? '' : `?q=${encodeURIComponent(q)}`}`)

test("a connection's teams and projects are offered, teams marked and their ids prefixed", async () => {
  const { svc } = await boot()
  const conn = await connectLinear(svc)
  expect((await svc.get(`/v1/sources/connections/${conn.id}/scopes`)).body).toEqual([
    { id: 'team:t-des', label: 'Design (team)' },
    { id: 'team:t-eng', label: 'Engineering (team)' },
    { id: 'p-web', label: 'Website' },
  ])
})

test('a project maps teams and projects, and the mapping is announced', async () => {
  const { svc } = await boot()
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  expect((await svc.get(`/v1/projects/${project.id}/sources`)).body).toEqual([])

  const events = await svc.events()
  const sources: ProjectSource[] = [{ connectionId: conn.id, scopeId: 'team:t-eng' }, { connectionId: conn.id, scopeId: 'p-web' }]
  expect((await svc.put(`/v1/projects/${project.id}/sources`, { sources })).body).toEqual(sources)
  expect((await events.next((m) => m.channel === 'sources:projects')).payload).toEqual({ projectId: project.id, sources })
  expect((await svc.get(`/v1/projects/${project.id}/sources`)).body).toEqual(sources)
  events.close()

  expect((await svc.put(`/v1/projects/${project.id}/sources`, { sources: [{ connectionId: 'gone', scopeId: 'p-web' }] })).body).toMatchObject({ error: 'unknown_connection' })
  expect((await svc.put(`/v1/projects/${project.id}/sources`, { sources: [{ connectionId: conn.id }] })).body).toMatchObject({ error: 'invalid_sources' })
  expect((await svc.get(`/v1/projects/${project.id}/sources`)).body).toEqual(sources)
})

test('an unmapped project lists nothing and asks Linear nothing', async () => {
  const { svc, linear } = await boot()
  await connectLinear(svc)
  linear.state.workspaces.get('lin_api_acme')!.issues = [stubIssue()]
  const project = await linearProject(svc)
  expect((await items(project.id)).body).toEqual({ items: [], failures: [] })
  expect(issueRequests()).toEqual([])
})

test('the list asks for active issues in the mapped teams and projects only, with labels capped at ten', async () => {
  const { svc } = await boot()
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  await mapScopes(svc, project, conn, ['team:t-eng', 'p-web'])
  await items(project.id)
  expect(issueRequests()).toEqual([{
    query: expect.stringContaining('labels(first: 10)'),
    variables: { filter: { and: [{ or: [{ team: { id: { in: ['t-eng'] } } }, { project: { id: { in: ['p-web'] } } }] }, { state: { type: { nin: ['completed', 'canceled', 'duplicate'] } } }] } },
    authorization: 'lin_api_acme',
  }])
})

test('search terms narrow the list by who, label, state, priority, cycle, project and team, beside any text', async () => {
  const { svc } = await boot()
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  await mapScopes(svc, project, conn, ['team:t-eng'])
  const scope = { or: [{ team: { id: { in: ['t-eng'] } } }] }
  const active = { state: { type: { nin: ['completed', 'canceled', 'duplicate'] } } }

  await items(project.id, 'assignee:@me label:"Tech debt" priority:high')
  await items(project.id, 'cycle:current no:assignee project:"Q4 launch" team:ENG')
  await items(project.id, 'is:started creator:ada login')
  await items(project.id, 'state:"In Review" fix: header')
  expect(issueRequests().map((r) => r.variables)).toEqual([
    { filter: { and: [scope, { assignee: { isMe: { eq: true } } }, { labels: { some: { name: { eqIgnoreCase: 'Tech debt' } } } }, { priority: { eq: 2 } }, active] } },
    { filter: { and: [scope, { cycle: { isActive: { eq: true } } }, { assignee: { null: true } }, { project: { name: { eqIgnoreCase: 'Q4 launch' } } }, { team: { or: [{ key: { eqIgnoreCase: 'ENG' } }, { name: { eqIgnoreCase: 'ENG' } }] } }, active] } },
    { filter: { and: [scope, { or: [{ title: { containsIgnoreCase: 'login' } }] }, { state: { type: { eq: 'started' } } }, { creator: { or: [{ name: { containsIgnoreCase: 'ada' } }, { displayName: { eqIgnoreCase: 'ada' } }] } }] } },
    { filter: { and: [scope, { or: [{ title: { containsIgnoreCase: 'fix: header' } }] }, { state: { name: { eqIgnoreCase: 'In Review' } } }] } },
  ])
})

test('a team’s key and a dash, as its identifiers start, lists the team’s open issues, and narrows a title search', async () => {
  const { svc } = await boot()
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  await mapScopes(svc, project, conn, ['team:t-eng'])
  const scope = { or: [{ team: { id: { in: ['t-eng'] } } }] }

  await items(project.id, 'SEC-')
  await items(project.id, 'sec- login')
  await items(project.id, 'SEC-42')
  expect(issueRequests().map((r) => r.variables)).toEqual([
    { filter: { and: [scope, { team: { key: { eqIgnoreCase: 'SEC' } } }, { state: { type: { nin: ['completed', 'canceled', 'duplicate'] } } }] } },
    { filter: { and: [scope, { or: [{ title: { containsIgnoreCase: 'login' } }] }, { team: { key: { eqIgnoreCase: 'sec' } } }] } },
    { filter: { and: [scope, { or: [{ title: { containsIgnoreCase: 'SEC-42' } }, { and: [{ team: { key: { eqIgnoreCase: 'SEC' } } }, { number: { eq: 42 } }] }] }] } },
  ])
})

test('a qualifier given a value it doesn’t take is refused, saying what it takes', async () => {
  const { svc } = await boot()
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  await mapScopes(svc, project, conn, ['team:t-eng'])
  const res = await items(project.id, 'priority:soon')
  expect([res.status, res.body.error, res.body.message]).toEqual([400, 'bad_terms', 'priority: takes urgent, high, medium, low or none, not “soon”.'])
  expect(issueRequests()).toEqual([])
})

test('a list past one page of Linear’s reads on, most recently updated first, up to 1,000 issues', async () => {
  const many = Array.from({ length: 1_100 }, (_, i) => stubIssue({ identifier: `ENG-${i + 1}`, title: `Issue ${i + 1}` }))
  const { svc } = await boot()
  booted!.linear.state.workspaces.get('lin_api_acme')!.issues = many
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  await mapScopes(svc, project, conn, ['team:t-eng'])

  const res = await items(project.id)
  expect((res.body as SourceItemList).items).toHaveLength(1_000)
  expect(issueRequests().map((r) => r.variables.after ?? null)).toEqual([null, '250', '500', '750'])
  expect(issueRequests()[0]!.query).toContain('orderBy: updatedAt')
})

test('searching asks for a title match, or a team key and number, or a bare number, within the mapped scopes', async () => {
  const { svc } = await boot()
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  await mapScopes(svc, project, conn, ['team:t-eng'])
  const scope = { or: [{ team: { id: { in: ['t-eng'] } } }] }

  await items(project.id, ' login ')
  await items(project.id, 'eng-42')
  await items(project.id, '#42')
  expect(issueRequests().map((r) => r.variables)).toEqual([
    { filter: { and: [scope, { or: [{ title: { containsIgnoreCase: 'login' } }] }] } },
    { filter: { and: [scope, { or: [{ title: { containsIgnoreCase: 'eng-42' } }, { and: [{ team: { key: { eqIgnoreCase: 'eng' } } }, { number: { eq: 42 } }] }] }] } },
    { filter: { and: [scope, { or: [{ title: { containsIgnoreCase: '#42' } }, { number: { eq: 42 } }] }] } },
  ])
})

test('my issues ask for active issues assigned to whoever connected, in the mapped scopes', async () => {
  const { svc, linear } = await boot()
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  expect((await svc.get(`/v1/projects/${project.id}/sources/linear/mine`)).body).toEqual({ items: [], failures: [] })
  expect(issueRequests()).toEqual([])

  await mapScopes(svc, project, conn, ['team:t-eng', 'p-web'])
  linear.state.workspaces.get('lin_api_acme')!.issues = [stubIssue({ identifier: 'ENG-2', priority: 4 }), stubIssue({ identifier: 'ENG-1', priority: 1 })]
  const list = (await svc.get(`/v1/projects/${project.id}/sources/linear/mine`)).body as SourceItemList
  expect(list.items.map((i) => [i.connectionId, i.identifier])).toEqual([[conn.id, 'ENG-1'], [conn.id, 'ENG-2']])
  expect(issueRequests().map((r) => r.variables)).toEqual([{
    filter: {
      and: [
        { or: [{ team: { id: { in: ['t-eng'] } } }, { project: { id: { in: ['p-web'] } } }] },
        { assignee: { isMe: { eq: true } } },
        { state: { type: { nin: ['completed', 'canceled', 'duplicate'] } } },
      ],
    },
  }])
})

test('issues sort urgent to low, then no priority, then most recently updated', async () => {
  const { svc, linear } = await boot()
  const conn = await connectLinear(svc)
  const project = await linearProject(svc)
  await mapScopes(svc, project, conn, ['team:t-eng'])
  linear.state.workspaces.get('lin_api_acme')!.issues = [
    stubIssue({ identifier: 'ENG-1', priority: 0, updatedAt: '2026-10-05T00:00:00.000Z' }),
    stubIssue({ identifier: 'ENG-2', priority: 4 }),
    stubIssue({ identifier: 'ENG-3', priority: 2, updatedAt: '2026-09-01T00:00:00.000Z' }),
    stubIssue({ identifier: 'ENG-4', priority: 1 }),
    stubIssue({ identifier: 'ENG-5', priority: 2, updatedAt: '2026-10-02T00:00:00.000Z' }),
    stubIssue({ identifier: 'ENG-6', priority: 0, updatedAt: '2026-10-09T00:00:00.000Z' }),
  ]
  const list = (await items(project.id)).body as SourceItemList
  expect(list.items.map((i) => i.identifier)).toEqual(['ENG-4', 'ENG-5', 'ENG-3', 'ENG-2', 'ENG-6', 'ENG-1'])
  expect(list.items[0]).toEqual({
    provider: 'linear',
    connectionId: conn.id,
    identifier: 'ENG-4',
    title: 'Issue ENG-4',
    url: 'https://linear.app/acme/issue/eng-4',
    summary: {
      id: 'uuid-ENG-4',
      identifier: 'ENG-4',
      title: 'Issue ENG-4',
      url: 'https://linear.app/acme/issue/eng-4',
      branchName: 'ada/eng-4',
      priority: 1,
      priorityLabel: 'Urgent',
      updatedAt: Date.parse('2026-10-01T00:00:00.000Z'),
      state: { name: 'In Progress', type: 'started', color: '#f2c94c' },
      assignee: null,
      labels: [],
    },
  })
})

test("two workspaces' identically named issues stay apart, each read with its own key and scopes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-linear-'))
  const { svc, linear } = await boot({ dataDir })
  const acme = await connectLinear(svc)
  const globex = await connectLinear(svc, 'lin_api_globex')
  const project = await linearProject(svc)
  await mapScopes(svc, project, acme, ['team:t-eng'])
  await mapScopes(svc, project, globex, ['team:g-eng'])
  linear.state.workspaces.get('lin_api_acme')!.issues = [stubIssue({ identifier: 'ENG-42', title: 'Acme login' })]
  linear.state.workspaces.get('lin_api_globex')!.issues = [stubIssue({ identifier: 'ENG-42', title: 'Globex billing' })]

  const list = (await items(project.id)).body as SourceItemList
  expect(list.failures).toEqual([])
  expect(list.items.map((i) => [i.connectionId, i.identifier, i.title]).sort()).toEqual([[acme.id, 'ENG-42', 'Acme login'], [globex.id, 'ENG-42', 'Globex billing']].sort())
  const sent = Object.fromEntries(issueRequests().map((r) => [r.authorization, (r.variables as any).filter.and[0]]))
  expect(sent).toEqual({ lin_api_acme: { or: [{ team: { id: { in: ['t-eng'] } } }] }, lin_api_globex: { or: [{ team: { id: { in: ['g-eng'] } } }] } })

  const db = new DatabaseSync(join(dataDir, 'sources.sqlite'), { readOnly: true })
  const cached = db.prepare('SELECT connection_id, identifier FROM items ORDER BY connection_id').all()
  db.close()
  expect(cached.map((row) => [row.connection_id, row.identifier]).sort()).toEqual([[acme.id, 'ENG-42'], [globex.id, 'ENG-42']].sort())
})

test("a workspace that fails is reported without hiding the other's issues", async () => {
  const { svc, linear } = await boot()
  const acme = await connectLinear(svc)
  const globex = await connectLinear(svc, 'lin_api_globex')
  const project = await linearProject(svc)
  await mapScopes(svc, project, acme, ['team:t-eng'])
  await mapScopes(svc, project, globex, ['team:g-eng'])
  linear.state.workspaces.get('lin_api_acme')!.issues = [stubIssue({ identifier: 'ENG-7' })]
  linear.state.failFor.set('lin_api_globex', 500)

  expect((await items(project.id)).body).toEqual({
    items: [expect.objectContaining({ connectionId: acme.id, identifier: 'ENG-7' })],
    failures: [{ connectionId: globex.id, error: 'linear_unavailable', message: "Linear didn't answer. Try again soon." }],
  })
})

test('a key Linear turns down while listing marks its connection needs-auth', async () => {
  const { svc, linear } = await boot()
  const acme = await connectLinear(svc)
  const globex = await connectLinear(svc, 'lin_api_globex')
  const project = await linearProject(svc)
  await mapScopes(svc, project, acme, ['team:t-eng'])
  await mapScopes(svc, project, globex, ['team:g-eng'])
  const events = await svc.events()
  linear.state.failFor.set('lin_api_globex', 401)

  expect(((await items(project.id)).body as SourceItemList).failures).toEqual([{ connectionId: globex.id, error: 'needs_auth', message: 'Linear turned down this key.' }])
  const announced = (await events.next((m) => m.channel === 'sources:connections')).payload as SourceConnection[]
  expect(announced.map((c) => [c.id, c.status])).toEqual([[acme.id, 'connected'], [globex.id, 'needs-auth']])
  events.close()
})

test('when every workspace fails the failure is the answer, preferring one that needs a new key', async () => {
  const { svc, linear } = await boot()
  const acme = await connectLinear(svc)
  const globex = await connectLinear(svc, 'lin_api_globex')
  const project = await linearProject(svc)
  await mapScopes(svc, project, acme, ['team:t-eng'])
  linear.state.failFor.set('lin_api_acme', 500)
  expect(await items(project.id)).toEqual({ status: 502, body: { error: 'linear_unavailable', message: "Linear didn't answer. Try again soon." } })

  await mapScopes(svc, project, globex, ['team:g-eng'])
  linear.state.failFor.set('lin_api_globex', 403)
  expect(await items(project.id)).toEqual({ status: 401, body: { error: 'needs_auth', message: 'Linear turned down this key.' } })
})

test("disconnecting forgets the connection's mapping, and a removed project forgets its own", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-linear-'))
  const { svc } = await boot({ dataDir })
  const acme = await connectLinear(svc)
  const globex = await connectLinear(svc, 'lin_api_globex')
  const project = await linearProject(svc)
  await mapScopes(svc, project, acme, ['team:t-eng'])
  await mapScopes(svc, project, globex, ['team:g-eng'])

  await svc.del(`/v1/sources/connections/${acme.id}`)
  expect((await svc.get(`/v1/projects/${project.id}/sources`)).body).toEqual([{ connectionId: globex.id, scopeId: 'team:g-eng' }])

  expect((await svc.del(`/v1/projects/${project.id}`)).status).toBeLessThan(300)
  const db = new DatabaseSync(join(dataDir, 'sources.sqlite'), { readOnly: true })
  const mapped = db.prepare('SELECT * FROM project_sources').all()
  db.close()
  expect(mapped).toEqual([])
})
