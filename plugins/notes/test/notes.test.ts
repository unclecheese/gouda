import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Settings, Worktree } from '@gouda/protocol/domain.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import { bootService, type TestService } from '@gouda/server/testkit'
import type { Note, NoteSummary } from '../src/contract/notes.ts'
import { notesPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup() {
  svc = await bootService({ plugins: [notesPlugin()] })
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { project, worktree, base: `/v1/worktrees/${worktree.id}/notes` }
}

const create = async (base: string, title: string) => {
  const res = await svc.post(base, { title })
  expect(res.status).toBe(201)
  return (res.body as { slug: string }).slug
}
const list = async (base: string) => (await svc.get(base)).body as NoteSummary[]

test('a note is a Markdown file with frontmatter under the worktree', async () => {
  const { worktree, base } = await setup()
  const slug = await create(base, 'Plan of attack')
  expect(slug).toBe('plan-of-attack')
  expect((await svc.patch(`${base}/${slug}`, { body: '# Steps\n\n1. Read\n' })).status).toBe(204)

  const dir = join(svc.dataDir, 'notes', 'worktree', worktree.id)
  const text = readFileSync(join(dir, 'plan-of-attack.md'), 'utf8')
  expect(text).toMatch(new RegExp(`^---\ntitle: Plan of attack\nauthor: user\nkind: scratch\noriginWorktreeId: ${worktree.id}\ncreatedAt: \\d+\n---\n# Steps\n\n1. Read\n$`))
  expect(readdirSync(dir)).toEqual(['plan-of-attack.md'])

  const note = (await svc.get(`${base}/${slug}`)).body as Note
  expect(note).toMatchObject({ slug, title: 'Plan of attack', author: 'user', kind: 'scratch', included: true, body: '# Steps\n\n1. Read\n' })
})

test('frontmatter keeps a fixed key order, with included only when opted out', async () => {
  const { worktree, base } = await setup()
  const file = join(svc.dataDir, 'notes', 'worktree', worktree.id, 'handoff.md')
  await create(base, 'Handoff')
  writeFileSync(file, '---\ntitle: Handoff\nauthor: agent\nkind: handoff\noriginSessionId: s1\noriginWorktreeId: w1\nincluded: false\ncreatedAt: 5\n---\nbody\n')
  expect((await svc.post(`${base}/handoff/title`, { title: 'Hand over' })).status).toBe(204)
  expect(readFileSync(file, 'utf8')).toBe('---\ntitle: Hand over\nauthor: agent\nkind: handoff\noriginSessionId: s1\noriginWorktreeId: w1\nincluded: false\ncreatedAt: 5\n---\nbody\n')
})

test('a hand-written file takes its title from the first heading, then the slug', async () => {
  const { worktree, base } = await setup()
  const dir = join(svc.dataDir, 'notes', 'worktree', worktree.id)
  await create(base, 'Seed')
  writeFileSync(join(dir, 'headed.md'), 'intro\n# From the heading\n')
  writeFileSync(join(dir, 'bare.md'), 'no heading here\n')
  writeFileSync(join(dir, 'ignored.txt'), 'not a note')
  const titles = Object.fromEntries((await list(base)).map((n) => [n.slug, n.title]))
  expect(titles).toEqual({ seed: 'Seed', headed: 'From the heading', bare: 'bare' })
})

test('slugs come from the title, de-duplicate, and survive a rename', async () => {
  const { base } = await setup()
  expect(await create(base, 'Fix the Header!!')).toBe('fix-the-header')
  expect(await create(base, 'Fix the header')).toBe('fix-the-header-2')
  expect(await create(base, 'Fix  the header')).toBe('fix-the-header-3')
  expect(await create(base, '!!!')).toBe('note')
  expect(await create(base, 'x'.repeat(80))).toBe('x'.repeat(60))
  expect((await svc.post(`${base}/fix-the-header/title`, { title: 'Header, fixed' })).status).toBe(204)
  expect((await svc.get(`${base}/fix-the-header`)).body).toMatchObject({ slug: 'fix-the-header', title: 'Header, fixed' })
})

test('a title stays on one line, so it never writes frontmatter', async () => {
  const { worktree, base } = await setup()
  const slug = await create(base, 'Plan\nincluded: false')
  expect((await svc.post(`${base}/${slug}/title`, { title: 'Renamed\r\nkind: plan' })).status).toBe(204)
  const text = readFileSync(join(svc.dataDir, 'notes', 'worktree', worktree.id, `${slug}.md`), 'utf8')
  expect(text.split('\n').slice(0, 4)).toEqual(['---', 'title: Renamed kind: plan', 'author: user', 'kind: scratch'])
  expect((await svc.get(`${base}/${slug}`)).body).toMatchObject({ title: 'Renamed kind: plan', kind: 'scratch', included: true })
})

test('listing an empty location leaves no folder behind', async () => {
  const { worktree, base } = await setup()
  expect(await list(base)).toEqual([])
  expect(existsSync(join(svc.dataDir, 'notes', 'worktree', worktree.id))).toBe(false)
})

test('the scratchpad slug is reserved for the scratchpad', async () => {
  const { base } = await setup()
  expect(await create(base, 'Scratchpad')).toBe('scratchpad-2')
  const made = await svc.post(base, { title: 'Scratchpad', scratchpad: true })
  expect(made).toEqual({ status: 201, body: { slug: 'scratchpad' } })
  const again = await svc.post(base, { title: 'Scratchpad', scratchpad: true })
  expect(again.body).toEqual({ slug: 'scratchpad' })
  expect((await list(base)).filter((n) => n.slug === 'scratchpad')).toHaveLength(1)
})

test('the list is newest first', async () => {
  const { base } = await setup()
  await create(base, 'First')
  await new Promise((r) => setTimeout(r, 20))
  await create(base, 'Second')
  expect((await list(base)).map((n) => n.slug)).toEqual(['second', 'first'])
  await new Promise((r) => setTimeout(r, 20))
  await svc.patch(`${base}/first`, { body: 'edited' })
  expect((await list(base)).map((n) => n.slug)).toEqual(['first', 'second'])
})

test('a deleted note is gone', async () => {
  const { base } = await setup()
  await create(base, 'Doomed')
  expect((await svc.del(`${base}/doomed`)).status).toBe(204)
  expect(await list(base)).toEqual([])
  expect((await svc.get(`${base}/doomed`)).status).toBe(404)
  expect((await svc.patch(`${base}/doomed`, { body: 'x' })).status).toBe(404)
})

test('bad input is refused', async () => {
  const { base } = await setup()
  await create(base, 'Kept')
  expect((await svc.post(base, {})).status).toBe(400)
  expect((await svc.patch(`${base}/kept`, { body: 3 })).status).toBe(400)
  expect((await svc.post(`${base}/kept/title`, { title: '   ' })).status).toBe(400)
  expect((await svc.get('/v1/worktrees/nope/notes')).status).toBe(404)
})

test('slugs and ids that try path traversal are rejected', async () => {
  const { worktree, base } = await setup()
  for (const slug of ['..%2F..%2Fsecrets', 'a%2Fb', '.hidden', 'a..b']) {
    expect((await svc.get(`${base}/${slug}`)).status).toBe(400)
    expect((await svc.patch(`${base}/${slug}`, { body: 'x' })).status).toBe(400)
    expect((await svc.del(`${base}/${slug}`)).status).toBe(400)
  }
  expect((await svc.get(`/v1/worktrees/..%2F${worktree.id}/notes`)).status).toBe(404)
})

test('every change publishes notes:changed for the worktree', async () => {
  const { worktree, base } = await setup()
  const events = await svc.events()
  const changed = () => events.next((m) => m.channel === 'notes:changed')
  await create(base, 'Watched')
  expect((await changed()).payload).toEqual({ worktreeId: worktree.id })
  await svc.patch(`${base}/watched`, { body: 'x' })
  await changed()
  await svc.post(`${base}/watched/title`, { title: 'Still watched' })
  await changed()
  await svc.del(`${base}/watched`)
  await changed()
  events.close()
})

test('project notes move into the project\'s Main, and included global notes into the global context', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gouda-notes-'))
  svc = await bootService({ dataDir, plugins: [notesPlugin()] })
  const project = await addProject(svc, await initRepo())
  const main = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const base = `/v1/worktrees/${main.id}/notes`
  await create(base, 'Conventions')
  await svc.patch('/v1/settings', { globalContext: 'Be brief.' })
  await svc.close()

  const old = (...path: string[]) => {
    mkdirSync(join(dataDir, 'notes', ...path.slice(0, -1)), { recursive: true })
    return join(dataDir, 'notes', ...path)
  }
  writeFileSync(old('project', project.id, 'conventions.md'), '---\ntitle: Old conventions\nauthor: user\nkind: scratch\ncreatedAt: 1\n---\nTabs, never spaces\n')
  writeFileSync(old('project', project.id, 'deploys.md'), '---\ntitle: Deploys\nauthor: user\nkind: plan\nincluded: false\ncreatedAt: 2\n---\nFridays off\n')
  writeFileSync(old('project', 'gone', 'orphan.md'), 'lost\n')
  writeFileSync(old('global', 'shell.md'), '---\ntitle: Shell\nauthor: user\nkind: scratch\ncreatedAt: 3\n---\nUse zsh\n')
  writeFileSync(old('global', 'private.md'), '---\ntitle: Private\nauthor: user\nkind: scratch\nincluded: false\ncreatedAt: 4\n---\nnot for Claude\n')
  writeFileSync(old('global', 'empty.md'), '---\ntitle: Empty\nauthor: user\nkind: scratch\ncreatedAt: 5\n---\n')

  svc = await bootService({ dataDir, plugins: [notesPlugin()] })
  const notes = Object.fromEntries((await list(base)).map((n) => [n.slug, n]))
  expect(Object.keys(notes).sort()).toEqual(['conventions', 'conventions-2', 'deploys'])
  expect(notes['conventions-2']).toMatchObject({ title: 'Old conventions', included: true })
  expect(notes.deploys).toMatchObject({ title: 'Deploys', kind: 'plan', included: false })
  expect(((await svc.get('/v1/settings')).body as Settings).globalContext).toBe('Be brief.\n\n### Shell\nUse zsh')
  expect(readdirSync(join(dataDir, 'notes'))).toEqual(['worktree'])
})

test('archiving keeps a worktree\'s notes and deleting it drops them', async () => {
  const { project } = await setup()
  const worktree = await createWorktree(svc, project, { name: 'spike' })
  const base = `/v1/worktrees/${worktree.id}/notes`
  await create(base, 'Keep me')
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(200)
  expect((await list(base)).map((n) => n.slug)).toEqual(['keep-me'])
  expect((await svc.del(`/v1/worktrees/${worktree.id}`)).status).toBe(204)
  expect(existsSync(join(svc.dataDir, 'notes', 'worktree', worktree.id))).toBe(false)
})

test('removing a project drops its worktrees\' notes', async () => {
  const { project, worktree, base } = await setup()
  await create(base, 'Worktree note')
  expect((await svc.del(`/v1/projects/${project.id}`)).status).toBe(204)
  expect(existsSync(join(svc.dataDir, 'notes', 'worktree', worktree.id))).toBe(false)
})

test('include is on by default and only an opt-out is written down', async () => {
  const { worktree, base } = await setup()
  await create(base, 'Private')
  const file = join(svc.dataDir, 'notes', 'worktree', worktree.id, 'private.md')
  const events = await svc.events()
  expect((await svc.post(`${base}/private/included`, { included: false })).status).toBe(204)
  await events.next((m) => m.channel === 'notes:changed')
  expect(readFileSync(file, 'utf8')).toContain('\nincluded: false\n')
  expect((await list(base))[0]).toMatchObject({ slug: 'private', included: false })
  expect((await svc.get(`${base}/private`)).body).toMatchObject({ included: false })
  await svc.post(`${base}/private/included`, { included: true })
  expect(readFileSync(file, 'utf8')).not.toContain('included')
  expect((await list(base))[0]).toMatchObject({ included: true })
  expect((await svc.post(`${base}/private/included`, { included: 'no' })).status).toBe(400)
  events.close()
})

test('appending through the handle starts the note, then adds each piece under the last', async () => {
  const notes = notesPlugin()
  svc = await bootService({ plugins: [notes] })
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const base = `/v1/worktrees/${worktree.id}/notes`
  const events = await svc.events()
  const init = { title: 'Handoffs', author: 'workflow', kind: 'handoff' } as const

  await notes.append(worktree.id, 'handoffs', '## Plan\nthe plan', init)
  await events.next((m) => m.channel === 'notes:changed')
  await Promise.all([
    notes.append(worktree.id, 'handoffs', '## Build\nbuilt', init),
    notes.append(worktree.id, 'handoffs', '## Test\ntested', init),
  ])

  const note = (await svc.get(`${base}/handoffs`)).body as Note
  expect(note).toMatchObject({ title: 'Handoffs', author: 'workflow', kind: 'handoff', originWorktreeId: worktree.id, included: true })
  expect(note.body).toBe('## Plan\nthe plan\n\n## Build\nbuilt\n\n## Test\ntested\n')
  events.close()
})

test('the handle sets a note not included, and the last of several writes keeps every change', async () => {
  const notes = notesPlugin()
  svc = await bootService({ plugins: [notes] })
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const init = { title: 'Log', author: 'workflow' } as const
  await notes.append(worktree.id, 'log', 'one', init)

  await Promise.all([notes.append(worktree.id, 'log', 'two', init), notes.setIncluded(worktree.id, 'log', false)])

  expect((await svc.get(`/v1/worktrees/${worktree.id}/notes/log`)).body).toMatchObject({ included: false, kind: 'scratch', body: 'one\n\ntwo\n' })
})
