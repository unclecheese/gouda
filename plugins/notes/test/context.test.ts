import { afterEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { addProject } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import { bootWithAgents, newSession, sessionStarts, turn } from '@gouda/plugin-agents/test/support.ts'
import { notesPlugin } from '../src/server/plugin.ts'

let svc: TestService
let agentState: string
afterEach(async () => svc?.close())

async function setup() {
  const notes = notesPlugin()
  ;({ svc, agentState } = await bootWithAgents({ context: [notes.context], plugins: [notes] }))
  const project = await addProject(svc, await initRepo())
  const worktree = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[])[0]!
  return { project, worktree }
}

const base = (where: Worktree | Project | 'global') =>
  where === 'global' ? '/v1/notes' : 'projectId' in where ? `/v1/worktrees/${where.id}/notes` : `/v1/projects/${where.id}/notes`

async function write(where: Worktree | Project | 'global', title: string, body: string) {
  const { slug } = (await svc.post(base(where), { title })).body as { slug: string }
  await svc.patch(`${base(where)}/${slug}`, { body })
  return slug
}

/** Starts a session in the worktree and returns the system prompt append Claude was given. */
async function appendFor(worktree: Worktree) {
  const session = (await newSession(svc, worktree))
  await turn(svc, session.id, 'echo hi')
  return sessionStarts(agentState).at(-1)!.meta?.systemPrompt?.append
}

test('included notes go to Claude worktree first, then project, then everywhere', async () => {
  const { project, worktree } = await setup()
  await write('global', 'Shell', 'Use rg.\n')
  await write(project, 'Conventions', '  Tabs, never spaces.  ')
  await write(worktree, 'Plan', '1. Read\n2. Write')
  expect(await appendFor(worktree)).toBe([
    '## Notes',
    '### Plan (scratch)',
    '1. Read\n2. Write',
    '### Conventions (scratch)',
    'Tabs, never spaces.',
    '### Shell (scratch)',
    'Use rg.',
  ].join('\n'))
})

test('empty notes, an untouched scratchpad, opted-out notes and other worktrees are left out', async () => {
  const { project, worktree } = await setup()
  await svc.post(base(worktree), { title: 'Scratchpad', scratchpad: true })
  await write(worktree, 'Blank', '   \n')
  const secret = await write(worktree, 'Secret', 'not for Claude')
  await svc.post(`${base(worktree)}/${secret}/included`, { included: false })
  const other = await addProject(svc, await initRepo())
  const otherWorktree = ((await svc.get(`/v1/worktrees?projectId=${other.id}`)).body as Worktree[])[0]!
  await write(otherWorktree, 'Elsewhere', 'other worktree')
  await write(other, 'Other project', 'other project')
  await write(project, 'Kept', 'this one')
  expect(await appendFor(worktree)).toBe('## Notes\n### Kept (scratch)\nthis one')
})

test('at most ten notes go, each cut to 2000 bytes', async () => {
  const { worktree } = await setup()
  await write(worktree, 'Long', 'é'.repeat(1500))
  for (let i = 0; i < 11; i++) await write('global', `Global ${i}`, `body ${i}`)
  const append = (await appendFor(worktree))!
  expect(append.match(/^### /gm)).toHaveLength(10)
  expect(append).toContain(`### Long (scratch)\n${'é'.repeat(1000)}\n###`)
})

test('a worktree with no included notes sends no append', async () => {
  const { worktree } = await setup()
  const secret = await write(worktree, 'Secret', 'hidden')
  await svc.post(`${base(worktree)}/${secret}/included`, { included: false })
  expect(await appendFor(worktree)).toBeUndefined()
  expect(sessionStarts(agentState)).toEqual([{ method: 'new', meta: null }])
})
