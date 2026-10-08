import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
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
  return { project, worktree, session }
}

const base = (where: Worktree | Project | 'global') =>
  where === 'global' ? '/v1/notes' : 'projectId' in where ? `/v1/worktrees/${where.id}/notes` : `/v1/projects/${where.id}/notes`

async function write(where: Worktree | Project | 'global', title: string, body: string) {
  const { slug } = (await svc.post(base(where), { title })).body as { slug: string }
  await svc.patch(`${base(where)}/${slug}`, { body })
  return slug
}

const output = (call: { output?: string }) => JSON.parse(call.output!)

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
