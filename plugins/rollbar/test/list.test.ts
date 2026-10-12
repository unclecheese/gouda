import { afterEach, expect, test } from 'vitest'
import type { SourceItemList } from '@gouda/plugin-sources/contract.ts'
import type { RollbarItemSummary } from '../src/contract.ts'
import { ITEM, TOKEN } from './fixtures.ts'
import { bootRollbar, connectRollbar, mapConnections, rollbarProject } from './support.ts'

let booted: Awaited<ReturnType<typeof bootRollbar>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

const boot = async () => {
  booted = await bootRollbar()
  booted.rollbar.state.projects.set('rb_read_api', { project: { id: 78, name: 'api' }, items: [{ ...ITEM, id: 8001, counter: 9, title: 'Timeout', last_occurrence_timestamp: 1_790_700_000 }], instances: {} })
  return booted
}

const itemRequests = () => booted!.rollbar.state.requests.filter((r) => r.path.startsWith('/api/1/items'))
const items = async (projectId: string, q?: string) =>
  (await booted!.svc.get(`/v1/projects/${projectId}/sources/rollbar/items${q === undefined ? '' : `?q=${encodeURIComponent(q)}`}`))

test('an unmapped project lists nothing and asks Rollbar nothing', async () => {
  const { svc } = await boot()
  await connectRollbar(svc)
  const project = await rollbarProject(svc)
  expect((await items(project.id)).body).toEqual({ items: [], failures: [] })
  expect(itemRequests()).toEqual([])
})

test("a mapped project lists its connections' active errors, most recently seen first, by counter, with levels in words", async () => {
  const { svc } = await boot()
  const web = await connectRollbar(svc)
  const api = await connectRollbar(svc, 'rb_read_api')
  const project = await rollbarProject(svc)
  await mapConnections(svc, project, web, api)

  const list = (await items(project.id)).body as SourceItemList
  expect(list.failures).toEqual([])
  expect(list.items.map((item) => [item.identifier, item.connectionId, item.title])).toEqual([
    ['#142', web.id, 'TypeError: token is null'],
    ['#9', api.id, 'Timeout'],
    ['#7', web.id, 'Disk almost full'],
  ])
  expect(list.items[0]).toEqual({
    provider: 'rollbar',
    connectionId: web.id,
    identifier: '#142',
    title: 'TypeError: token is null',
    url: 'https://rollbar.com/item/9001/',
    summary: {
      id: '9001',
      counter: 142,
      title: 'TypeError: token is null',
      level: 'error',
      environment: 'production',
      status: 'active',
      totalOccurrences: 1234,
      firstOccurrenceAt: 1_790_000_000_000,
      lastOccurrenceAt: 1_791_000_000_000,
      framework: 'node',
    } satisfies RollbarItemSummary,
  })
  expect(list.items[2]!.summary).toEqual({
    id: '9002', counter: 7, title: 'Disk almost full', level: 'warning', environment: null, status: null,
    totalOccurrences: null, firstOccurrenceAt: null, lastOccurrenceAt: 1_790_500_000_000, framework: null,
  })
  expect(itemRequests().filter((r) => r.token === TOKEN).map((r) => r.path)).toEqual(['/api/1/items?status=active&page=1'])
})

test('the list reads at most three pages of 100', async () => {
  const { svc, rollbar } = await boot()
  rollbar.state.projects.get(TOKEN)!.items = Array.from({ length: 350 }, (_, i) => ({ id: 10_000 + i, counter: i + 1, title: `Error ${i + 1}` }))
  const web = await connectRollbar(svc)
  const project = await rollbarProject(svc)
  await mapConnections(svc, project, web)

  expect(((await items(project.id)).body as SourceItemList).items).toHaveLength(300)
  expect(itemRequests().map((r) => r.path)).toEqual([1, 2, 3].map((page) => `/api/1/items?status=active&page=${page}`))
})

test('searching matches the title, or a counter with or without its #', async () => {
  const { svc } = await boot()
  const web = await connectRollbar(svc)
  const project = await rollbarProject(svc)
  await mapConnections(svc, project, web)
  const found = async (q: string) => ((await items(project.id, q)).body as SourceItemList).items.map((item) => item.identifier)
  expect(await found('typeerror')).toEqual(['#142'])
  expect(await found('#7')).toEqual(['#7'])
  expect(await found('142')).toEqual(['#142'])
  expect(await found('nothing like it')).toEqual([])
})

test("a connection that fails is reported beside the others' errors, and when all fail the failure is the answer", async () => {
  const { svc, rollbar } = await boot()
  const web = await connectRollbar(svc)
  const api = await connectRollbar(svc, 'rb_read_api')
  const project = await rollbarProject(svc)
  await mapConnections(svc, project, web, api)

  rollbar.state.failFor.set('rb_read_api', 401)
  const partial = (await items(project.id)).body as SourceItemList
  expect(partial.items.map((item) => item.identifier)).toEqual(['#142', '#7'])
  expect(partial.failures).toEqual([{ connectionId: api.id, error: 'needs_auth', message: 'Rollbar turned down this token.' }])

  rollbar.state.failFor.set(TOKEN, 500)
  const total = await items(project.id)
  expect(total.status).toBe(401)
  expect(total.body).toMatchObject({ error: 'needs_auth' })
})
