import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { ExternalSession } from '../src/contract/external.ts'
import { bootWithAgents, newSession, primaryWorktree, transcript, turn } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

const sessions: ExternalSession[] = [
  { id: 'ext-old', title: 'Older work', updatedAt: 1_000, gitBranch: 'main' },
  { id: 'ext-new', title: 'Header fix', updatedAt: 2_000, gitBranch: 'feature/header' },
]

async function boot(dataDir?: string, agentState?: string) {
  const { svc } = await bootWithAgents({ claudeSessions: sessions, dataDir, agentState })
  running.push(svc)
  return svc
}

test("Claude Code sessions for the worktree are listed newest first, minus ones already open", async () => {
  const svc = await boot()
  const worktree = await primaryWorktree(svc)
  expect((await svc.get(`/v1/worktrees/${worktree.id}/claude-sessions`)).body).toEqual([sessions[1], sessions[0]])
  await svc.post(`/v1/worktrees/${worktree.id}/sessions`, { resume: 'ext-new' })
  expect((await svc.get(`/v1/worktrees/${worktree.id}/claude-sessions`)).body).toEqual([sessions[0]])
})

test('resuming a session brings its history into the transcript, and it carries on', async () => {
  const svc = await boot()
  const worktree = await primaryWorktree(svc)
  const res = await svc.post(`/v1/worktrees/${worktree.id}/sessions`, { resume: 'ext-new' })
  expect(res.status).toBe(201)
  const session = res.body as Session
  expect(session).toMatchObject({ acpSessionId: 'ext-new', title: 'Header fix' })

  await waitFor(async () => (await transcript(svc, session.id)).some((e) => e.type === 'tool'))
  expect(await transcript(svc, session.id)).toEqual([
    { type: 'user_message', text: 'Fix the header', messageId: 'u1', append: true },
    { type: 'assistant_message', text: 'Done, it was CSS.', messageId: 'a1', append: true },
    expect.objectContaining({ type: 'tool', tool: expect.objectContaining({ id: 't1', status: 'completed' }) }),
  ])

  const events = await turn(svc, session.id, 'echo still here')
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'still here' }))
})

test('a session already open in Gouda, or one Claude has no record of, cannot be resumed', async () => {
  const svc = await boot()
  const worktree = await primaryWorktree(svc)
  await svc.post(`/v1/worktrees/${worktree.id}/sessions`, { resume: 'ext-new' })
  expect((await svc.post(`/v1/worktrees/${worktree.id}/sessions`, { resume: 'ext-new' })).status).toBe(409)
  expect((await svc.post(`/v1/worktrees/${worktree.id}/sessions`, { resume: 'ext-unknown' })).status).toBe(404)
})

test("a resumed session's history isn't replayed again after a restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-import-'))
  const agentState = await mkdtemp(join(tmpdir(), 'gouda-agent-'))
  const first = await boot(dataDir, agentState)
  const worktree = await primaryWorktree(first)
  const session = (await first.post(`/v1/worktrees/${worktree.id}/sessions`, { resume: 'ext-new' })).body as Session
  await waitFor(async () => (await transcript(first, session.id)).some((e) => e.type === 'tool'))
  await first.service.close()

  const second = await boot(dataDir, agentState)
  await turn(second, session.id, 'echo again')
  const events = await transcript(second, session.id)
  expect(events.filter((e) => e.type === 'user_message' && e.text === 'Fix the header')).toHaveLength(1)
})

test('plain new sessions still start empty', async () => {
  const svc = await boot()
  const session = await newSession(svc, await primaryWorktree(svc))
  expect(session.acpSessionId).toBeNull()
})
