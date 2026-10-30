import { afterEach, expect, test } from 'vitest'
import type { SourceConnection, SourceItemList } from '@gouda/plugin-sources/contract.ts'
import { bootLinear, connectLinear } from './support.ts'
import { stubIssue } from './stub-linear.ts'

let booted: Awaited<ReturnType<typeof bootLinear>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

const boot = async () => {
  booted = await bootLinear()
  booted.linear.state.keys.set('lin_api_globex', { name: 'Ada L', organization: { name: 'Globex' } })
  return booted
}

const issueRequests = () => booted!.linear.state.requests.filter((r) => /^\s*query Issues\b/.test(r.query))
const lookup = (identifiers: unknown) => booted!.svc.post('/v1/sources/linear/lookup', { identifiers })

test('a batch lookup asks each workspace once, by team key and numbers, and keeps their identically named issues apart', async () => {
  const { svc, linear } = await boot()
  const acme = await connectLinear(svc)
  const globex = await connectLinear(svc, 'lin_api_globex')
  linear.state.workspaces.set('lin_api_acme', { teams: [], projects: [], issues: [stubIssue({ identifier: 'ENG-42', title: 'Acme login' }), stubIssue({ identifier: 'DES-7' })] })
  linear.state.workspaces.set('lin_api_globex', {
    teams: [],
    projects: [],
    issues: [stubIssue({ identifier: 'ENG-42', title: 'Globex billing', url: 'https://linear.app/globex/issue/ENG-42/globex-billing' })],
  })

  const res = await lookup(['ENG-42', 'eng-4', 'DES-7', 'ENG-42', 'not an issue'])
  expect(res.status).toBe(200)
  const list = res.body as SourceItemList
  expect(list.failures).toEqual([])
  expect(list.items.map((i) => [i.connectionId, i.identifier, i.title]).sort()).toEqual([
    [acme.id, 'DES-7', 'Issue DES-7'],
    [acme.id, 'ENG-42', 'Acme login'],
    [globex.id, 'ENG-42', 'Globex billing'],
  ].sort())
  const filter = { or: [{ and: [{ team: { key: { eqIgnoreCase: 'ENG' } } }, { number: { in: [42, 4] } }] }, { and: [{ team: { key: { eqIgnoreCase: 'DES' } } }, { number: { eq: 7 } }] }] }
  expect(issueRequests().map((r) => [r.authorization, r.variables]).sort()).toEqual([
    ['lin_api_acme', { filter }],
    ['lin_api_globex', { filter }],
  ])
})

test('a lookup with nothing to find, or nothing connected, asks Linear nothing', async () => {
  const { svc } = await boot()
  expect((await lookup(['ENG-1'])).body).toEqual({ items: [], failures: [] })
  await connectLinear(svc)
  expect((await lookup([])).body).toEqual({ items: [], failures: [] })
  expect((await lookup(['nope'])).body).toEqual({ items: [], failures: [] })
  expect(issueRequests()).toEqual([])
  expect((await lookup('ENG-1')).body).toMatchObject({ error: 'invalid_identifiers' })
})

test("a workspace that fails is reported beside the others' issues, and one that turns the key down is marked", async () => {
  const { svc, linear } = await boot()
  const acme = await connectLinear(svc)
  const globex = await connectLinear(svc, 'lin_api_globex')
  linear.state.workspaces.set('lin_api_acme', { teams: [], projects: [], issues: [stubIssue({ identifier: 'ENG-7' })] })
  linear.state.failFor.set('lin_api_globex', 401)

  expect((await lookup(['ENG-7'])).body).toEqual({
    items: [expect.objectContaining({ connectionId: acme.id, identifier: 'ENG-7' })],
    failures: [{ connectionId: globex.id, error: 'needs_auth', message: expect.any(String) }],
  })
  const connections = (await svc.get('/v1/sources/connections')).body as SourceConnection[]
  expect(connections.find((c) => c.id === globex.id)?.status).toBe('needs-auth')

  linear.state.failFor.set('lin_api_acme', 500)
  const res = await lookup(['ENG-7'])
  expect(res.status).toBe(401)
  expect(res.body).toMatchObject({ error: 'needs_auth' })
})
