import { afterEach, expect, test } from 'vitest'
import type { IssueView } from '@gouda/plugin-sources/contract.ts'
import { bootLinear } from './support.ts'

let booted: Awaited<ReturnType<typeof bootLinear>> | undefined
afterEach(async () => {
  await booted?.close()
  booted = undefined
})

test('the Issues section starts with Linear views for whoever connected, the current cycle and what’s unassigned', async () => {
  booted = await bootLinear()
  expect((await booted.svc.get('/v1/sources/views')).body).toEqual([
    { id: 'linear-mine', provider: 'linear', name: 'Assigned to me', query: 'assignee:@me' },
    { id: 'linear-cycle', provider: 'linear', name: 'Current cycle', query: 'cycle:current' },
    { id: 'linear-unassigned', provider: 'linear', name: 'Unassigned', query: 'no:assignee' },
  ] satisfies IssueView[])
})

test('saving the views puts them in place of the others, tidied, and says so', async () => {
  booted = await bootLinear()
  const events = await booted.svc.events()
  const res = await booted.svc.put('/v1/sources/views', [
    { id: 'linear-mine', provider: 'linear', name: ' Mine ', query: 'assignee:@me   is:started' },
    { provider: 'linear', name: 'Bugs', query: 'label:Bug' },
  ])
  expect(res.status).toBe(200)
  const saved = res.body as IssueView[]
  expect(saved.map(({ provider, name, query }) => ({ provider, name, query }))).toEqual([
    { provider: 'linear', name: 'Mine', query: 'assignee:@me is:started' },
    { provider: 'linear', name: 'Bugs', query: 'label:Bug' },
  ])
  expect(saved[0]!.id).toBe('linear-mine')
  expect((await events.next((m) => m.channel === 'sources:views')).payload).toEqual(saved)
  events.close()
  expect((await booted.svc.get('/v1/sources/views')).body).toEqual(saved)
})

test('a view of a source Gouda doesn’t have, or without a name, is refused and nothing changes', async () => {
  booted = await bootLinear()
  const before = (await booted.svc.get('/v1/sources/views')).body
  const elsewhere = await booted.svc.put('/v1/sources/views', [{ provider: 'jira', name: 'Mine', query: '' }])
  expect([elsewhere.status, elsewhere.body.error]).toEqual([400, 'bad_view'])
  const nameless = await booted.svc.put('/v1/sources/views', [{ provider: 'linear', name: ' ', query: '' }])
  expect([nameless.status, nameless.body.error]).toEqual([400, 'bad_view'])
  expect((await booted.svc.get('/v1/sources/views')).body).toEqual(before)
})
