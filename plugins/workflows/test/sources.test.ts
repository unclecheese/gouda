import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { same } from '@gouda/core/values.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import type { WorkflowCheck, WorkflowListing, WorkflowSource } from '../src/contract.ts'
import { boot, flow } from './support.ts'

const REVIEW = `format_version = 1
name = "Review"

# Reads first, then asks.
[[steps]]
id = "read"
prompt = "Read the issue"

[[steps]]
id = "approve"
kind = "gate-human"
after = ["read"]
`

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const fileOf = (base: string, file: string) => join(base, '.gouda', 'workflows', `${file}.toml`)
const sources = (worktree: Worktree, layer = 'repo', file = '') => `/v1/worktrees/${worktree.id}/workflow-files${file ? `/${layer}/${file}` : ''}`

const listing = async (svc: TestService, worktree: Worktree) => (await svc.get(`/v1/worktrees/${worktree.id}/workflows`)).body as WorkflowListing

test('a workflow’s source is its text, hash, layer and path, with the definition the catalogue reads', async () => {
  const { svc, worktree, write } = await boot()
  write('review', REVIEW)

  const res = await svc.get(sources(worktree, 'repo', 'review'))
  expect(res.status).toBe(200)
  const source = res.body as WorkflowSource
  expect(source).toMatchObject({
    id: 'repo:review',
    layer: 'repo',
    file: 'review',
    path: fileOf(worktree.path, 'review'),
    text: REVIEW,
    hash: hash(REVIEW),
    problems: [],
  })
  expect(source.definition).toEqual({
    formatVersion: 1,
    name: 'Review',
    steps: [{ id: 'read', name: 'read', kind: 'agent', prompt: 'Read the issue' }, { id: 'approve', name: 'approve', kind: 'gate-human', after: ['read'] }],
  })
})

test('a file that can’t be read opens with the catalogue’s problems and no definition, and a valid one that fails its checks keeps its definition', async () => {
  const { svc, worktree, home, write } = await boot()
  write('broken', 'format_version = 1\nname = "Broken"\n[[steps]\nid = "x"\n')
  write('lost', flow('Lost', '[[steps]]\nid = "a"\nafter = ["nowhere"]\n'), home)

  const broken = (await svc.get(sources(worktree, 'repo', 'broken'))).body as WorkflowSource
  const { errors } = await listing(svc, worktree)
  expect(broken.definition).toBeNull()
  expect(broken.problems).toEqual([errors.find((error) => error.id === 'repo:broken')!.message])

  const lost = (await svc.get(sources(worktree, 'user', 'lost'))).body as WorkflowSource
  expect(lost.path).toBe(fileOf(home, 'lost'))
  expect(lost.definition?.name).toBe('Lost')
  expect(lost.problems.join('\n')).toBe(errors.find((error) => error.id === 'user:lost')!.message)

  expect((await svc.get(sources(worktree, 'repo', 'missing'))).status).toBe(404)
})

test('validate checks unsaved text or a definition the way the catalogue would, and gives back the written TOML', async () => {
  const { svc, worktree, write } = await boot()
  write('child', flow('Child', '[[inputs]]\nname = "topic"\nrequired = true\n[[steps]]\nid = "a"\n'))
  const validate = async (body: object) => (await svc.post(`${sources(worktree, 'repo', 'parent')}/validate`, body)).body as WorkflowCheck

  const good = await validate({ text: flow('Parent', '# hi\n[[steps]]\nid = "go"\nprompt = "Go"\n') })
  expect(good.problems).toEqual([])
  expect(good.definition).toMatchObject({ name: 'Parent', steps: [{ id: 'go', prompt: 'Go' }] })
  expect(good.toml).toBe('format_version = 1\nname = "Parent"\n\n[[steps]]\nid = "go"\nname = "go"\nkind = "agent"\nprompt = "Go"\n')

  const child = await validate({ text: flow('Parent', '[[steps]]\nid = "run"\nkind = "workflow"\nworkflow = "child"\n') })
  expect(child.definition).not.toBeNull()
  expect(child.problems).toEqual(["step 'run' doesn't give 'Child' its required input 'topic'"])

  const unparsed = await validate({ text: 'name = "Parent"\n[[steps]\n' })
  expect(unparsed).toMatchObject({ definition: null, toml: null })
  expect(unparsed.problems).toHaveLength(1)

  const fromDefinition = await validate({ definition: { formatVersion: 1, name: 'Parent', steps: [{ id: 'go', name: 'Go', kind: 'agent', after: ['gone'] }] } })
  expect(fromDefinition.definition).toMatchObject({ steps: [{ id: 'go', after: ['gone'] }] })
  expect(fromDefinition.problems).toEqual(["step 'Go' waits on unknown step 'gone'"])
  expect(fromDefinition.toml).toBe('format_version = 1\nname = "Parent"\n\n[[steps]]\nid = "go"\nname = "Go"\nkind = "agent"\nafter = ["gone"]\n')

  const empty = await validate({ definition: { formatVersion: 1, name: 'Parent', steps: [] } })
  expect(empty).toEqual({ definition: null, problems: ['no [[steps]] declared'], toml: 'format_version = 1\nname = "Parent"\n' })

  expect((await svc.post(`${sources(worktree, 'repo', 'parent')}/validate`, {})).status).toBe(400)
})

test('problems the checks can place say which step and field, input, output or trigger they’re about', async () => {
  const { svc, worktree } = await boot()
  const text = flow('Placed', `max_concurrency = 9

[[inputs]]
name = "9lives"

[[steps]]
id = "go"
kind = "terminal:command"
timeout_ms = -1

[[steps]]
id = "then"
after = ["gone"]

[[outputs]]
name = "result"
from = { step = "go" }

[[triggers]]
on = "nothing-happened"
`)
  const check = (await svc.post(`${sources(worktree, 'repo', 'placed')}/validate`, { text })).body as WorkflowCheck
  const placed = check.placed ?? []
  const at = (place: object) => placed.filter((problem) => same(problem.at, place)).map((problem) => problem.message)
  expect(at({ input: 0 })).toEqual(["input 1 has an invalid name '9lives'"])
  expect(at({ step: 'go', field: 'timeoutMs' })).toEqual(["step 'go' timeout_ms must be a positive integer"])
  expect(at({ step: 'then', field: 'after' })).toEqual(["step 'then' waits on unknown step 'gone'"])
  expect(at({ output: 0 })).toEqual(["output 'result' needs a schema", expect.stringContaining("output 'result' from")])
  expect(at({ trigger: 0 })).toEqual([expect.stringContaining('trigger 1 on must be one of')])
  expect(check.problems).toEqual(expect.arrayContaining(['max_concurrency must be an integer from 1 to 4', ...placed.map((problem) => problem.message)]))
  expect(placed.some((problem) => problem.message.startsWith('max_concurrency'))).toBe(false)
})

test('save writes the file against its base hash and republishes the worktree’s git status', async () => {
  const { svc, worktree, write } = await boot()
  write('review', REVIEW)
  const events = await svc.events()
  const before = (await svc.get(sources(worktree, 'repo', 'review'))).body as WorkflowSource
  const text = REVIEW.replace('Read the issue', 'Read the issue twice')

  const res = await svc.put(sources(worktree, 'repo', 'review'), { baseHash: before.hash, text })
  expect(res.status).toBe(200)
  expect(readFileSync(fileOf(worktree.path, 'review'), 'utf8')).toBe(text)
  expect(res.body).toMatchObject({ text, hash: hash(text), problems: [] })
  await events.next((m) => m.channel === 'git:status' && (m.payload as { worktreeId: string }).worktreeId === worktree.id)

  const definition = { formatVersion: 1, name: 'Rewritten', steps: [{ id: 'only', name: 'Only', kind: 'agent', prompt: 'Hi' }] }
  const saved = await svc.put(sources(worktree, 'repo', 'review'), { baseHash: hash(text), definition })
  expect(saved.status).toBe(200)
  expect(readFileSync(fileOf(worktree.path, 'review'), 'utf8')).toBe('format_version = 1\nname = "Rewritten"\n\n[[steps]]\nid = "only"\nname = "Only"\nkind = "agent"\nprompt = "Hi"\n')
})

test('saving against a stale hash is refused with the file’s current text, and the file is left alone', async () => {
  const { svc, worktree, home, write } = await boot()
  write('tidy', flow('Tidy', '[[steps]]\nid = "a"\n'), home)
  const opened = (await svc.get(sources(worktree, 'user', 'tidy'))).body as WorkflowSource
  const theirs = flow('Tidy theirs', '[[steps]]\nid = "a"\n')
  writeFileSync(fileOf(home, 'tidy'), theirs)

  const res = await svc.put(sources(worktree, 'user', 'tidy'), { baseHash: opened.hash, text: flow('Tidy mine', '[[steps]]\nid = "a"\n') })
  expect(res.status).toBe(409)
  expect(res.body).toMatchObject({ error: 'workflow_changed', current: { text: theirs, hash: hash(theirs), definition: { name: 'Tidy theirs' } } })
  expect(readFileSync(fileOf(home, 'tidy'), 'utf8')).toBe(theirs)

  expect((await svc.put(sources(worktree, 'user', 'tidy'), { text: theirs })).status).toBe(400)
})

test('a new workflow starts from a valid template under a file name made from its name, in the layer asked for', async () => {
  const { svc, worktree, home } = await boot()

  const repo = await svc.post(sources(worktree), { layer: 'repo', name: '  Ship It: Release! ' })
  expect(repo.status).toBe(201)
  expect(repo.body).toMatchObject({ id: 'repo:ship-it-release', layer: 'repo', file: 'ship-it-release', problems: [], definition: { name: 'Ship It: Release!' } })
  expect((repo.body as WorkflowSource).definition!.steps).toHaveLength(1)
  expect(existsSync(fileOf(worktree.path, 'ship-it-release'))).toBe(true)

  const user = await svc.post(sources(worktree), { layer: 'user', name: 'Tidy' })
  expect(user.body).toMatchObject({ id: 'user:tidy', path: fileOf(home, 'tidy') })
  expect((await listing(svc, worktree)).workflows.map((w) => w.id)).toEqual(['repo:ship-it-release', 'user:tidy'])

  const again = await svc.post(sources(worktree), { layer: 'user', name: 'tidy' })
  expect(again.status).toBe(409)
  expect((await svc.post(sources(worktree), { layer: 'user', name: '!!!' })).status).toBe(400)
  expect((await svc.post(sources(worktree), { layer: 'elsewhere', name: 'Tidy' })).status).toBe(400)
})

test('a preview says what a new workflow’s file would be without writing it, and a new workflow can start from text of its own', async () => {
  const { svc, worktree, home, write } = await boot()
  write('review', REVIEW)

  const preview = await svc.post(sources(worktree), { layer: 'user', name: 'Tidy up', preview: true })
  expect(preview.status).toBe(200)
  expect(preview.body).toMatchObject({ id: 'user:tidy-up', path: fileOf(home, 'tidy-up'), problems: [], definition: { name: 'Tidy up' } })
  expect(existsSync(fileOf(home, 'tidy-up'))).toBe(false)
  expect((await svc.post(sources(worktree), { layer: 'repo', name: 'Review', preview: true })).status).toBe(409)
  expect((await svc.post(sources(worktree), { layer: 'repo', name: '!!!', preview: true })).status).toBe(400)

  const drafted = REVIEW.replace('name = "Review"', 'name = "Tidy up"')
  const created = await svc.post(sources(worktree), { layer: 'user', name: 'Tidy up', text: drafted })
  expect(created.status).toBe(201)
  expect(created.body).toMatchObject({ id: 'user:tidy-up', text: drafted, definition: { name: 'Tidy up' } })
  expect(readFileSync(fileOf(home, 'tidy-up'), 'utf8')).toBe(drafted)
  expect((await svc.post(sources(worktree), { layer: 'user', name: 'Other', text: 42 })).status).toBe(400)
})

test('delete removes the file, and duplicate copies it to the other layer unless one is there', async () => {
  const { svc, worktree, home, write } = await boot()
  write('review', REVIEW)

  const copy = await svc.post(`${sources(worktree, 'repo', 'review')}/duplicate`, {})
  expect(copy.status).toBe(201)
  expect(copy.body).toMatchObject({ id: 'user:review', text: REVIEW })
  expect(readFileSync(fileOf(home, 'review'), 'utf8')).toBe(REVIEW)
  expect((await svc.post(`${sources(worktree, 'user', 'review')}/duplicate`, {})).status).toBe(409)

  expect((await svc.del(sources(worktree, 'repo', 'review'))).status).toBe(204)
  expect(existsSync(fileOf(worktree.path, 'review'))).toBe(false)
  expect((await svc.post(`${sources(worktree, 'user', 'review')}/duplicate`, {})).status).toBe(201)
  expect(readFileSync(fileOf(worktree.path, 'review'), 'utf8')).toBe(REVIEW)
  expect((await svc.del(sources(worktree, 'repo', 'gone'))).status).toBe(404)
})

test('file names that leave the workflow folders are refused, and nothing is written', async () => {
  const { svc, worktree, home } = await boot()
  const text = flow('Escape', '[[steps]]\nid = "a"\n')

  for (const file of ['..%2Fescape', '..%2F..%2Fescape', 'a%5Cb', 'a%00b']) {
    expect((await svc.put(sources(worktree, 'repo', file), { baseHash: hash(''), text })).status).toBe(400)
    expect((await svc.get(sources(worktree, 'user', file))).status).toBe(400)
  }
  expect((await svc.get(sources(worktree, 'shared', 'review'))).status).toBe(400)
  for (const base of [worktree.path, home]) {
    expect(existsSync(join(base, '.gouda', 'escape.toml'))).toBe(false)
    expect(existsSync(join(base, 'escape.toml'))).toBe(false)
  }
})
