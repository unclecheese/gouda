import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { Note } from '../src/contract/notes.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithAgents, callTool, newSession } from '@gouda/plugin-agents/test/support.ts'
import { notesPlugin } from '../src/server/plugin.ts'

let svc: TestService
afterEach(async () => svc?.close())

async function setup() {
  const notes = notesPlugin()
  ;({ svc } = await bootWithAgents({ tools: notes.agentTools, plugins: [notes] }))
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const session = await newSession(svc, worktree)
  return { notes, project, worktree, session }
}

const base = (where: Worktree | Project | 'global') =>
  where === 'global' ? '/v1/notes' : 'projectId' in where ? `/v1/worktrees/${where.id}/notes` : `/v1/projects/${where.id}/notes`

async function write(where: Worktree | Project | 'global', title: string, body: string) {
  const { slug } = (await svc.post(base(where), { title })).body as { slug: string }
  await svc.patch(`${base(where)}/${slug}`, { body })
  return slug
}

const output = (call: { output?: string }) => JSON.parse(call.output!)

const note = async (where: Worktree | Project | 'global', slug: string) => (await svc.get(`${base(where)}/${slug}`)).body as Note

test('Claude lists the worktree’s notes by default, and its project’s or global ones on request', async () => {
  const { project, worktree, session } = await setup()
  await write(worktree, 'Plan', 'Read it')
  await write(project, 'Conventions', 'Tabs')
  await write('global', 'Habits', 'Tea')
  const other = await createWorktree(svc, project, { name: 'other' })
  await write(other, 'Elsewhere', 'Not here')

  const listed = await callTool(svc, session.id, 'notes_list')
  expect(listed).toMatchObject({ status: 'completed', title: 'List worktree notes' })
  expect(output(listed)).toEqual([{ slug: 'plan', title: 'Plan', kind: 'scratch', author: 'user', included: true }])
  expect(output(await callTool(svc, session.id, 'notes_list', { scope: 'project' })).map((n: { slug: string }) => n.slug)).toEqual(['conventions'])
  expect(output(await callTool(svc, session.id, 'notes_list', { scope: 'global' })).map((n: { slug: string }) => n.slug)).toEqual(['habits'])
})

test('Claude reads a note by slug from its worktree, project or everywhere', async () => {
  const { project, worktree, session } = await setup()
  await write(worktree, 'Plan', 'Read it')
  await write(project, 'Conventions', 'Tabs')

  const read = await callTool(svc, session.id, 'notes_read', { slug: 'plan' })
  expect(read).toMatchObject({ status: 'completed', title: 'Read note plan', verb: 'read', subject: 'note plan' })
  expect(output(read)).toEqual({ slug: 'plan', title: 'Plan', kind: 'scratch', author: 'user', included: true, body: 'Read it' })
  expect(output(await callTool(svc, session.id, 'notes_read', { slug: 'conventions', scope: 'project' }))).toMatchObject({ body: 'Tabs' })
})

test('another worktree’s notes are out of reach, and a missing note says so', async () => {
  const { project, session } = await setup()
  const other = await createWorktree(svc, project, { name: 'other' })
  await write(other, 'Secret', 'Not yours')

  expect(await callTool(svc, session.id, 'notes_read', { slug: 'secret' })).toMatchObject({ status: 'failed', output: "There's no worktree note named secret." })
  expect(await callTool(svc, session.id, 'notes_read', { slug: '../secret' })).toMatchObject({ status: 'failed', output: "That isn't a valid note name." })
  expect(await callTool(svc, session.id, 'notes_read', {})).toMatchObject({ status: 'failed', output: expect.stringContaining('slug') })
})

test('Claude writes a note that doesn’t exist yet as its own, and the Notes panel hears of it', async () => {
  const { worktree, session } = await setup()
  const events = await svc.events()

  const wrote = await callTool(svc, session.id, 'notes_write', { slug: 'plan', body: '1. Read\n', title: 'The plan' })
  expect(wrote).toMatchObject({ status: 'completed', title: 'Wrote note plan', verb: 'wrote', subject: 'note plan' })
  expect((await events.next((m) => m.channel === 'notes:changed')).payload).toEqual({ scope: 'worktree', worktreeId: worktree.id })
  expect(await note(worktree, 'plan')).toMatchObject({
    title: 'The plan',
    author: 'claude',
    originSessionId: session.id,
    originWorktreeId: worktree.id,
    included: true,
    body: '1. Read\n',
  })
  events.close()
})

test('Claude replaces a note’s body, and the note becomes Claude’s', async () => {
  const { worktree, session } = await setup()
  await write(worktree, 'Plan', 'Mine')

  await callTool(svc, session.id, 'notes_write', { slug: 'plan', body: 'Claude’s now' })
  expect(await note(worktree, 'plan')).toMatchObject({ title: 'Plan', author: 'claude', originSessionId: session.id, body: 'Claude’s now' })
})

test('Claude appends to a note, starting it if it’s missing, in its project or everywhere', async () => {
  const { project, session } = await setup()
  const events = await svc.events()

  const appended = await callTool(svc, session.id, 'notes_append', { slug: 'findings', text: 'One', scope: 'project' })
  expect(appended).toMatchObject({ status: 'completed', title: 'Appended to note findings' })
  expect((await events.next((m) => m.channel === 'notes:changed')).payload).toEqual({ scope: 'project', projectId: project.id })
  await callTool(svc, session.id, 'notes_append', { slug: 'findings', text: 'Two', scope: 'project' })
  expect(await note(project, 'findings')).toMatchObject({ title: 'findings', author: 'claude', originSessionId: session.id, body: 'One\n\nTwo\n' })

  await callTool(svc, session.id, 'notes_write', { slug: 'habits', body: 'Tea', scope: 'global' })
  expect(await note('global', 'habits')).toMatchObject({ author: 'claude', body: 'Tea' })
  events.close()
})

test('appending to someone else’s note leaves it theirs', async () => {
  const { worktree, session } = await setup()
  await write(worktree, 'Plan', 'Mine')

  await callTool(svc, session.id, 'notes_append', { slug: 'plan', text: 'And Claude’s' })
  expect(await note(worktree, 'plan')).toMatchObject({ author: 'user', originSessionId: null, body: 'Mine\n\nAnd Claude’s\n' })
})

test('a write and an append to one note both land', async () => {
  const { notes, worktree, session } = await setup()
  const location = { scope: 'worktree', worktreeId: worktree.id } as const
  const writer = { author: 'claude', originSessionId: session.id } as const

  await Promise.all([notes.write(location, 'log', 'first', writer), notes.append(location, 'log', 'second', { title: 'log', ...writer })])

  expect((await note(worktree, 'log')).body).toBe('first\n\nsecond\n')
})

test('a note that can’t be read is left alone rather than started over', async () => {
  const { worktree, session } = await setup()
  await write(worktree, 'Plan', 'Mine')
  const file = join(svc.dataDir, 'notes', 'worktree', worktree.id, 'plan.md')
  await chmod(file, 0o000)
  try {
    expect(await callTool(svc, session.id, 'notes_write', { slug: 'plan', body: 'Claude’s now' })).toMatchObject({ status: 'failed' })
    expect(await callTool(svc, session.id, 'notes_append', { slug: 'plan', text: 'And Claude’s' })).toMatchObject({ status: 'failed' })
  } finally {
    await chmod(file, 0o644)
  }
  expect(await note(worktree, 'plan')).toMatchObject({ title: 'Plan', author: 'user', body: 'Mine' })
})

test('a write with a bad name or no body tells Claude why', async () => {
  const { session } = await setup()

  expect(await callTool(svc, session.id, 'notes_write', { slug: '../plan', body: 'x' })).toMatchObject({ status: 'failed', output: "That isn't a valid note name." })
  expect(await callTool(svc, session.id, 'notes_append', { slug: 'plan' })).toMatchObject({ status: 'failed', output: expect.stringContaining('text') })
})
