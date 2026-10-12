import { afterEach, expect, test } from 'vitest'
import type { CachedSourceDetail, SourceConnection } from '@gouda/plugin-sources/contract.ts'
import type { LinearIssueDetail } from '../src/contract.ts'
import { DETAIL_TTL_MS } from '../src/server/source.ts'
import { bootLinear, connectLinear } from './support.ts'
import { stubIssue, type StubIssue } from './stub-linear.ts'

let booted: Awaited<ReturnType<typeof bootLinear>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

let clock = Date.parse('2026-10-12T00:00:00.000Z')

const boot = async (issues: StubIssue[]) => {
  booted = await bootLinear({ now: () => clock })
  booted.linear.state.workspaces.set('lin_api_acme', { teams: [], projects: [], issues })
  booted.linear.state.keys.set('lin_api_globex', { name: 'Ada L', organization: { name: 'Globex' } })
  return { ...booted, conn: await connectLinear(booted.svc) }
}

const detailRequests = () => booted!.linear.state.requests.filter((r) => /^\s*query IssueDetail\b/.test(r.query))
const detailPath = (conn: SourceConnection, identifier: string, refresh = false) =>
  `/v1/sources/linear/items/${identifier}?connection=${conn.id}${refresh ? '&refresh=1' : ''}`
const read = async (conn: SourceConnection, identifier: string, refresh = false) => {
  const res = await booted!.svc.get(detailPath(conn, identifier, refresh))
  return { status: res.status, body: res.body as CachedSourceDetail<LinearIssueDetail> & { error?: string } }
}

const FULL: StubIssue = stubIssue({
  identifier: 'ENG-42',
  title: 'Fix login',
  description: 'Steps:\n\n![screen](https://uploads.linear.app/a.png)',
  creator: { name: 'Grace Hopper' },
  createdAt: '2026-09-01T00:00:00.000Z',
  estimate: 3,
  team: { id: 't-eng', key: 'ENG', name: 'Engineering' },
  project: { id: 'p-website', name: 'Website' },
  labels: { nodes: [{ id: 'l-bug', name: 'Bug', color: '#f00' }] },
  attachments: { nodes: [{ id: 'a1', title: 'PR #12', subtitle: 'Open', url: 'https://github.com/acme/web/pull/12', sourceType: 'github' }] },
  parent: { identifier: 'ENG-40', title: 'Login epic', state: { name: 'In Progress', type: 'started', color: '#f2c94c' } },
  children: { nodes: [{ identifier: 'ENG-43', title: 'Tests', state: { name: 'Done', type: 'completed', color: '#5e6ad2' } }] },
  relations: { nodes: [{ id: 'r1', type: 'blocks', relatedIssue: { identifier: 'ENG-50', title: 'Checkout', state: null } }] },
  inverseRelations: { nodes: [{ id: 'r2', type: 'blocks', issue: { identifier: 'ENG-30', title: 'Auth service', state: null } }] },
  comments: {
    nodes: [
      { id: 'c2', body: 'On it', createdAt: '2026-09-03T00:00:00.000Z', user: { name: 'Ada Lovelace' }, parent: { id: 'c1' } },
      { id: 'c1', body: 'Seen on Safari', createdAt: '2026-09-02T00:00:00.000Z', user: { name: 'Grace Hopper' }, parent: null },
    ],
  },
  history: {
    nodes: [{
      id: 'h1', createdAt: '2026-09-02T12:00:00.000Z', actor: { name: 'Ada Lovelace' }, botActor: null,
      fromState: { name: 'Todo' }, toState: { name: 'In Progress', color: '#f2c94c' },
      fromAssignee: null, toAssignee: { name: 'Ada Lovelace' }, addedLabelIds: ['l-bug'], removedLabelIds: null, fromTitle: null, toTitle: null,
    }],
  },
})

test("one query reads an issue's description, facts, links, relations, comments and history", async () => {
  const { conn } = await boot([FULL])
  const { status, body } = await read(conn, 'ENG-42')
  expect(status).toBe(200)
  expect(detailRequests()).toEqual([{
    query: expect.stringMatching(/comments\(first: 50\)[\s\S]*history\(first: 50\)/),
    variables: { filter: { team: { key: { eqIgnoreCase: 'ENG' } }, number: { eq: 42 } } },
    authorization: 'lin_api_acme',
  }])
  expect(body).toMatchObject({ provider: 'linear', connectionId: conn.id, identifier: 'ENG-42', title: 'Fix login', fetchedAt: clock, stale: null })
  expect(body.summary).toMatchObject({ id: 'uuid-ENG-42', labels: [{ name: 'Bug', color: '#f00' }] })
  expect(body.detail).toMatchObject({
    id: 'uuid-ENG-42',
    description: 'Steps:\n\n![screen](https://uploads.linear.app/a.png)',
    creator: 'Grace Hopper',
    estimate: 3,
    team: { key: 'ENG', name: 'Engineering' },
    project: 'Website',
    attachments: [{ id: 'a1', title: 'PR #12', subtitle: 'Open', url: 'https://github.com/acme/web/pull/12', source: 'github' }],
    parent: { identifier: 'ENG-40', title: 'Login epic' },
    children: [{ identifier: 'ENG-43', state: { type: 'completed' } }],
    relations: [{ label: 'Blocks', issue: { identifier: 'ENG-50' } }, { label: 'Blocked by', issue: { identifier: 'ENG-30' } }],
  })
  expect(body.detail.comments.map((c) => [c.id, c.author, c.parentId])).toEqual([['c1', 'Grace Hopper', null], ['c2', 'Ada Lovelace', 'c1']])
  expect(body.detail.activity.map((a) => [a.actor, a.text])).toEqual([
    ['Grace Hopper', 'created the issue'],
    ['Ada Lovelace', 'moved from Todo to In Progress'],
    ['Ada Lovelace', 'self-assigned the issue'],
    ['Ada Lovelace', 'added label Bug'],
  ])
})

test('the detail is served from the cache for ten minutes, then read again', async () => {
  const { conn, linear } = await boot([stubIssue({ identifier: 'ENG-1', title: 'Old title' })])
  const first = await read(conn, 'ENG-1')
  linear.state.workspaces.get('lin_api_acme')!.issues[0]!.title = 'New title'

  clock += DETAIL_TTL_MS - 1
  expect((await read(conn, 'ENG-1')).body).toMatchObject({ title: 'Old title', fetchedAt: first.body.fetchedAt })
  expect((await read(conn, 'eng-1')).body).toMatchObject({ identifier: 'ENG-1', title: 'Old title', fetchedAt: first.body.fetchedAt })
  expect(detailRequests()).toHaveLength(1)

  clock += 1
  expect((await read(conn, 'ENG-1')).body).toMatchObject({ title: 'New title', fetchedAt: clock, stale: null })
  expect(detailRequests()).toHaveLength(2)
})

test('Refresh reads the issue again whatever its age', async () => {
  const { conn } = await boot([stubIssue({ identifier: 'ENG-1' })])
  await read(conn, 'ENG-1')
  await read(conn, 'ENG-1', true)
  expect(detailRequests()).toHaveLength(2)
})

test('a failed refresh serves the last copy and says why, and with nothing cached the failure is the answer', async () => {
  const { conn, linear } = await boot([stubIssue({ identifier: 'ENG-1' })])
  linear.state.failNext = 500
  expect((await read(conn, 'ENG-1')).body).toMatchObject({ error: 'linear_unavailable' })

  const kept = await read(conn, 'ENG-1')
  linear.state.failNext = 500
  expect((await read(conn, 'ENG-1', true)).body).toMatchObject({
    identifier: 'ENG-1',
    fetchedAt: kept.body.fetchedAt,
    stale: { error: 'linear_unavailable', message: "Linear didn't answer. Try again soon." },
  })
})

test('a key Linear turns down on refresh marks the connection, and the last copy still shows', async () => {
  const { svc, conn, linear } = await boot([stubIssue({ identifier: 'ENG-1' })])
  await read(conn, 'ENG-1')
  linear.state.failNext = 401
  expect((await read(conn, 'ENG-1', true)).body.stale).toMatchObject({ error: 'needs_auth' })
  expect(((await svc.get('/v1/sources/connections')).body as SourceConnection[])[0]!.status).toBe('needs-auth')
})

test("an issue Linear doesn't have, or a name that isn't an identifier, is not found without asking twice", async () => {
  const { conn } = await boot([])
  expect((await read(conn, 'ENG-9')).status).toBe(404)
  expect((await read(conn, 'not-an-id!')).status).toBe(404)
  expect(detailRequests()).toHaveLength(1)
})

test("the detail needs one of the provider's connections", async () => {
  const { svc, conn } = await boot([stubIssue()])
  expect((await svc.get('/v1/sources/linear/items/ENG-1')).body).toMatchObject({ error: 'missing_connection' })
  expect((await svc.get('/v1/sources/linear/items/ENG-1?connection=gone')).status).toBe(404)
  expect((await svc.get(`/v1/sources/rollbar/items/ENG-1?connection=${conn.id}`)).body).toMatchObject({ error: 'unknown_provider' })
})

test("two workspaces' ENG-1 are read and cached apart", async () => {
  const { svc, conn, linear } = await boot([stubIssue({ identifier: 'ENG-1', title: 'Acme login' })])
  const globex = await connectLinear(svc, 'lin_api_globex')
  linear.state.workspaces.set('lin_api_globex', { teams: [], projects: [], issues: [stubIssue({ identifier: 'ENG-1', title: 'Globex billing' })] })
  expect((await read(conn, 'ENG-1')).body.title).toBe('Acme login')
  expect((await read(globex, 'ENG-1')).body.title).toBe('Globex billing')
  expect((await read(conn, 'ENG-1')).body.title).toBe('Acme login')
  expect(detailRequests().map((r) => r.authorization)).toEqual(['lin_api_acme', 'lin_api_globex'])
})

test("a comment is posted with the issue's UUID and its own id, and the answer holds it", async () => {
  const { svc, conn, linear } = await boot([stubIssue({ identifier: 'ENG-1' })])
  const res = await svc.post(`/v1/sources/linear/items/ENG-1/comments?connection=${conn.id}`, { body: '  Looks good  ' })
  expect(res.status).toBe(201)
  expect(linear.state.comments).toEqual([{
    authorization: 'lin_api_acme',
    input: { issueId: 'uuid-ENG-1', body: 'Looks good', id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
  }])
  const detail = (res.body as CachedSourceDetail<LinearIssueDetail>).detail
  expect(detail.comments).toEqual([expect.objectContaining({ body: 'Looks good', author: 'Ada Lovelace', parentId: null })])
  expect(detailRequests()).toHaveLength(2)
})

test('a reply is posted under its comment', async () => {
  const { svc, conn, linear } = await boot([stubIssue({ identifier: 'ENG-1' })])
  await svc.post(`/v1/sources/linear/items/ENG-1/comments?connection=${conn.id}`, { body: 'Agreed', parentId: 'c1' })
  expect(linear.state.comments[0]!.input).toMatchObject({ issueId: 'uuid-ENG-1', body: 'Agreed', parentId: 'c1' })
})

test('an empty comment is refused before Linear is asked', async () => {
  const { svc, conn, linear } = await boot([stubIssue({ identifier: 'ENG-1' })])
  expect((await svc.post(`/v1/sources/linear/items/ENG-1/comments?connection=${conn.id}`, { body: '  ' })).body).toMatchObject({ error: 'missing_body' })
  expect(linear.state.comments).toEqual([])
  expect(detailRequests()).toEqual([])
})
