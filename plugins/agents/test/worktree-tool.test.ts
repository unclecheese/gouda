import { existsSync } from 'node:fs'
import { afterEach, expect, test } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { git } from '@gouda/server/test/repos.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import { DECLINED } from '../src/server/tools.ts'
import { bootWithAgents, callAskedTool, callTool, newSession, primaryWorktree, transcript } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

async function boot() {
  const booted = await bootWithAgents()
  svc = booted.svc
  const worktree = await primaryWorktree(booted.svc)
  return { svc: booted.svc, worktree, session: await newSession(booted.svc, worktree) }
}

const listed = async (svc: TestService, projectId: string) => (await svc.get(`/v1/worktrees?projectId=${projectId}`)).body as Worktree[]

test('Claude makes a worktree on a new branch in its own project, ready once the call returns, and Gouda hears it was created', async () => {
  const { svc, worktree, session } = await boot()
  const events = await svc.events()

  const call = await callTool(svc, session.id, 'worktree_create', { name: 'Spike it' })

  expect(call).toMatchObject({ status: 'completed', title: 'Created worktree Spike it' })
  const made = JSON.parse(call.output!) as { id: string; name: string; branch: string; path: string }
  expect(made).toMatchObject({ name: 'Spike it', branch: 'spike-it' })
  expect(git(made.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('spike-it')
  expect((await listed(svc, worktree.projectId)).find((w) => w.id === made.id)).toMatchObject({ provisioning: null })
  const created = await events.next((m) => m.channel === 'worktrees:created' && (m.payload as { worktreeId: string }).worktreeId === made.id)
  expect(created.payload).toMatchObject({ projectId: worktree.projectId, origin: null, base: 'main' })
  events.close()
})

test('with `existing`, Claude checks out a branch that has no worktree, named after the branch', async () => {
  const { svc, worktree, session } = await boot()
  git(worktree.path, 'branch', 'feature/old')

  const call = await callTool(svc, session.id, 'worktree_create', { existing: true, branch: 'feature/old' })

  expect(call).toMatchObject({ status: 'completed', title: 'Created worktree feature/old' })
  const made = JSON.parse(call.output!) as { name: string; branch: string; path: string }
  expect(made).toMatchObject({ name: 'feature/old', branch: 'feature/old' })
  expect(existsSync(made.path)).toBe(true)
})

test('with a prompt, the user is asked first, then a Claude session in the new worktree gets the prompt', async () => {
  const { svc, session } = await boot()

  const { request, call } = await callAskedTool(svc, session.id, 'worktree_create', { name: 'Handoff', prompt: 'echo picked up' }, 'allow')

  expect(request).toMatchObject({ title: 'Create worktree Handoff with a Claude session', body: 'Name: Handoff\nBranch: handoff\nBase: main\n\necho picked up' })
  expect(call).toMatchObject({ status: 'completed', title: 'Created worktree Handoff with a Claude session' })
  const made = JSON.parse(call.output!) as { id: string; sessionId: string }
  expect((await svc.get(`/v1/sessions?worktreeId=${made.id}`)).body).toEqual([expect.objectContaining({ id: made.sessionId, worktreeId: made.id })])
  const handedOff = await waitFor(async () => {
    const events = await transcript(svc, made.sessionId)
    return events.some((e) => e.type === 'turn_completed') && events
  })
  expect(JSON.stringify(handedOff)).toContain('picked up')
})

test('when the user turns down a prompt, no worktree is made', async () => {
  const { svc, worktree, session } = await boot()

  const { call } = await callAskedTool(svc, session.id, 'worktree_create', { name: 'Unwanted', prompt: 'echo no' }, 'reject')

  expect(call).toMatchObject({ status: 'failed', output: DECLINED })
  expect((await listed(svc, worktree.projectId)).map((w) => w.name)).not.toContain('Unwanted')
})

test('Claude is told why a worktree could not be made', async () => {
  const { svc, worktree, session } = await boot()

  expect(await callTool(svc, session.id, 'worktree_create', {})).toMatchObject({ status: 'failed', output: expect.stringContaining('Give a name for a new branch') })
  expect(await callTool(svc, session.id, 'worktree_create', { existing: true, branch: 'nope' })).toMatchObject({ status: 'failed', output: "nope already has a worktree, or doesn't exist." })

  await svc.patch(`/v1/projects/${worktree.projectId}`, { postCreateCommand: 'exit 3' })
  const failed = await callTool(svc, session.id, 'worktree_create', { name: 'doomed' })
  expect(failed).toMatchObject({ status: 'failed', output: "Couldn't make the worktree: Post-create command exited with 3." })
})
