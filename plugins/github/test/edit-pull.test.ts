import { afterEach, expect, test } from 'vitest'
import type { PullDetail } from '../src/contract.ts'
import { bootGitHub, PR } from './support.ts'
import { stubDetail } from './stub-github.ts'

let env: Awaited<ReturnType<typeof bootGitHub>>
afterEach(async () => env?.close())

async function mirrored(extra: Parameters<typeof stubDetail>[1] = {}) {
  env = await bootGitHub()
  env.gh.state.details.set('acme/widgets#7', stubDetail(7, { title: 'Add widgets', body: 'Adds **widgets**.', bodyHTML: '<p>Adds <strong>widgets</strong>.</p>', ...extra }))
  await env.svc.get(`${PR}/7`)
  return env
}

const read = async () => (await env.svc.get(`${PR}/7`)).body as PullDetail

test('the detail carries the markdown body beside the rendered one', async () => {
  await mirrored({ lastEditedAt: '2026-10-03T00:00:00Z' })

  const { pull } = await read()

  expect(pull).toMatchObject({ body: 'Adds **widgets**.', bodyHtml: '<p>Adds <strong>widgets</strong>.</p>', lastEditedAt: Date.parse('2026-10-03T00:00:00Z') })
})

const patches = () => env.gh.state.requests.filter((r) => r.method === 'PATCH' && r.path === '/repos/acme/widgets/pulls/7').map((r) => JSON.parse(r.body))

async function expectSynced(action: () => Promise<{ status: number; body: unknown }>) {
  const events = await env.svc.events()
  const res = await action()
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  const synced = await events.next((m) => m.channel === 'github:pr-synced')
  events.close()
  expect(synced.payload).toMatchObject({ repo: 'acme/widgets', number: 7 })
  return res
}

test('a title edit from the current title patches only the title and lands in the mirror', async () => {
  await mirrored()

  const res = await expectSynced(() => env.svc.patch(`${PR}/7`, { title: 'Add more widgets', base: { title: 'Add widgets' } }))

  expect(res.body).toEqual({ title: 'Add more widgets', body: 'Adds **widgets**.' })
  expect(patches()).toEqual([{ title: 'Add more widgets' }])
  env.gh.state.graphqlErrors = ['down']
  expect((await read()).pull).toMatchObject({ title: 'Add more widgets', body: 'Adds **widgets**.' })
})

test('a title edit goes through when only the body changed on GitHub, and leaves that body alone', async () => {
  await mirrored()
  env.gh.state.details.get('acme/widgets#7')!.body = 'Rewritten on github.com.'

  const res = await env.svc.patch(`${PR}/7`, { title: 'Add more widgets', base: { title: 'Add widgets' } })

  expect(res.status).toBe(200)
  expect(patches()).toEqual([{ title: 'Add more widgets' }])
  expect(env.gh.state.details.get('acme/widgets#7')!.body).toBe('Rewritten on github.com.')
  expect(res.body).toEqual({ title: 'Add more widgets', body: 'Rewritten on github.com.' })
})

test('a field changed on GitHub since the edit began is pull_edited with its current value, and nothing is patched', async () => {
  await mirrored()
  const detail = env.gh.state.details.get('acme/widgets#7')!
  detail.title = 'Add widgets, take two'

  const title = await env.svc.patch(`${PR}/7`, { title: 'Mine', base: { title: 'Add widgets' } })
  expect([title.status, title.body.error, title.body.current]).toEqual([409, 'pull_edited', { title: 'Add widgets, take two' }])

  detail.body = 'Theirs.'
  const both = await env.svc.patch(`${PR}/7`, { title: 'Mine', body: 'Mine.', base: { title: 'Add widgets, take two', body: 'Adds **widgets**.' } })
  expect([both.status, both.body.current]).toEqual([409, { body: 'Theirs.' }])

  expect(patches()).toEqual([])
  expect((await read()).pull!.title).toBe('Add widgets, take two')
})

test('a body edit writes the markdown and mirrors the rendered body', async () => {
  await mirrored({ body: null, bodyHTML: null })

  const res = await expectSynced(() => env.svc.patch(`${PR}/7`, { body: 'Now described.', base: { body: null } }))

  expect(res.body).toEqual({ title: 'Add widgets', body: 'Now described.' })
  expect(patches()).toEqual([{ body: 'Now described.' }])
  expect((await read()).pull).toMatchObject({ body: 'Now described.', bodyHtml: '<p>Now described.</p>' })
})

test('an empty body and a base of none are the same, and line endings are not a change', async () => {
  await mirrored({ body: 'One\r\nTwo' })

  expect((await env.svc.patch(`${PR}/7`, { body: 'Three', base: { body: 'One\nTwo' } })).status).toBe(200)
  env.gh.state.details.get('acme/widgets#7')!.body = ''
  expect((await env.svc.patch(`${PR}/7`, { body: 'Four', base: { body: null } })).status).toBe(200)
})

test('an edit needs a title or a body, a title with words in it, and the value each was edited from', async () => {
  await mirrored()

  for (const body of [{}, { title: '  ', base: { title: 'Add widgets' } }, { title: 'New' }, { body: 'New', base: {} }]) {
    expect((await env.svc.patch(`${PR}/7`, body)).status, JSON.stringify(body)).toBe(400)
  }
  expect(patches()).toEqual([])
})
