import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { WorktreeContext } from '@gouda/plugin-agents/contract/context.ts'
import { addProject, createWorktree } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithAgents, newSession, sessionStarts, turn } from '@gouda/plugin-agents/test/support.ts'
import { notesPlugin } from '../src/server/plugin.ts'

let svc: TestService
let agentState: string
afterEach(async () => svc?.close())

async function setup() {
  const notes = notesPlugin()
  ;({ svc, agentState } = await bootWithAgents({ sections: notes.contextSections, plugins: [notes] }))
  const project = await addProject(svc, await initRepo())
  const main = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  const worktree = await createWorktree(svc, project, { name: 'spike' })
  return { project, main, worktree }
}

const base = (worktree: Worktree) => `/v1/worktrees/${worktree.id}/notes`

async function write(worktree: Worktree, title: string, body: string) {
  const { slug } = (await svc.post(base(worktree), { title })).body as { slug: string }
  await svc.patch(`${base(worktree)}/${slug}`, { body })
  return slug
}

/** Starts a session in the worktree and returns the system prompt append Claude was given, without its heading. */
async function appendFor(worktree: Worktree) {
  const session = (await newSession(svc, worktree))
  await turn(svc, session.id, 'echo hi')
  const append = sessionStarts(agentState).at(-1)!.meta?.systemPrompt?.append
  return append?.slice(append.indexOf('\n\n') + 2)
}

const sectionOf = async (worktree: Worktree, id: string) =>
  ((await svc.get(`/v1/worktrees/${worktree.id}/context`)).body as WorktreeContext).sections.find((s) => s.id === id)!

test('Claude gets the worktree\'s notes, then Main\'s, then the global context', async () => {
  const { main, worktree } = await setup()
  await svc.patch('/v1/settings', { globalContext: 'Use rg.\n' })
  await write(main, 'Conventions', '  Tabs, never spaces.  ')
  await write(worktree, 'Plan', '1. Read\n2. Write')
  expect(await appendFor(worktree)).toBe([
    '## Notes\n### Plan (scratch)\n1. Read\n2. Write',
    '## Project notes\n### Conventions (scratch)\nTabs, never spaces.',
    '## Global context\nUse rg.',
  ].join('\n\n'))
})

test('a project folder archived before Gouda kept one per project gives way to the live one, whose notes the other worktrees get', async () => {
  const { project, main, worktree } = await setup()
  const { worktrees } = svc.service.ctx
  worktrees.update(main.id, { archivedAt: Date.now() })
  const folder = worktrees.insertPrimary(project, 'main')
  await write(folder, 'Conventions', 'Tabs.')
  expect(await sectionOf(worktree, 'project-notes')).toMatchObject({ items: [{ label: 'Conventions', jump: { worktreeId: folder.id } }] })
})

test('Main\'s notes are its own Notes, not project notes as well', async () => {
  const { main } = await setup()
  await write(main, 'Conventions', 'Tabs.')
  expect(await appendFor(main)).toBe('## Notes\n### Conventions (scratch)\nTabs.')
})

test('empty notes, an untouched scratchpad, opted-out notes and other worktrees are left out', async () => {
  const { main, worktree } = await setup()
  await svc.post(base(worktree), { title: 'Scratchpad', scratchpad: true })
  await write(worktree, 'Blank', '   \n')
  const secret = await write(worktree, 'Secret', 'not for Claude')
  await svc.post(`${base(worktree)}/${secret}/included`, { included: false })
  const hidden = await write(main, 'Hidden', 'not from Main either')
  await svc.post(`${base(main)}/${hidden}/included`, { included: false })
  const other = await addProject(svc, await initRepo())
  const otherMain = ((await svc.get(`/v1/worktrees?projectId=${other.id}`)).body as Worktree[])[0]!
  await write(otherMain, 'Other project', 'other project')
  await write(worktree, 'Kept', 'this one')
  expect(await appendFor(worktree)).toBe('## Notes\n### Kept (scratch)\nthis one')
})

test('at most ten notes go, each cut to 2000 bytes', async () => {
  const { worktree } = await setup()
  for (let i = 0; i < 11; i++) await write(worktree, `Note ${i}`, `body ${i}`)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await write(worktree, 'Long', 'é'.repeat(1500))
  const append = (await appendFor(worktree))!
  expect(append.match(/^### /gm)).toHaveLength(10)
  expect(append).toContain(`### Long (scratch)\n${'é'.repeat(998)}…`)
  expect((await sectionOf(worktree, 'notes')).omitted).toBe(2)
})

test('each note says where to edit it: in this worktree, on Main, or in Settings', async () => {
  const { main, worktree } = await setup()
  const plan = await write(worktree, 'Plan', 'Read.')
  const conventions = await write(main, 'Conventions', 'Tabs.')
  await svc.patch('/v1/settings', { globalContext: 'Be brief.' })
  expect(await sectionOf(worktree, 'notes')).toMatchObject({
    label: 'Notes',
    defaultIncluded: true,
    included: true,
    budget: { maxItems: 10, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
    items: [{ id: plan, kind: 'scratch', label: 'Plan', body: 'Read.', origin: { author: 'user' }, jump: { tool: 'context', label: 'Edit note', worktreeId: worktree.id, id: plan } }],
  })
  expect(await sectionOf(worktree, 'project-notes')).toMatchObject({
    label: 'Project notes',
    items: [{ id: conventions, label: 'Conventions', jump: { tool: 'context', label: 'Edit on Main', worktreeId: main.id, id: conventions } }],
  })
  expect(await sectionOf(worktree, 'global')).toMatchObject({
    label: 'Global context',
    items: [{ id: 'global', label: 'Global context', body: 'Be brief.', jump: { tool: 'settings', label: 'Edit in Settings', id: 'context' } }],
  })
})

test('a worktree with no included notes and no global context sends no append', async () => {
  const { worktree } = await setup()
  const secret = await write(worktree, 'Secret', 'hidden')
  await svc.post(`${base(worktree)}/${secret}/included`, { included: false })
  expect(await appendFor(worktree)).toBeUndefined()
  expect(sessionStarts(agentState).map((start) => start.meta?.systemPrompt)).toEqual([undefined])
})
