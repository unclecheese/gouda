import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session, Worktree } from '@gouda/protocol/domain.ts'
import { createWorktree, addProject, waitFor } from '@gouda/server/test/helpers.ts'
import { initRepo } from '@gouda/server/test/repos.ts'
import type { TestService } from '@gouda/server/testkit'
import type { AgentEvent } from '../src/contract/events.ts'
import { bootWithAgents, newSession, primaryWorktree, prompt, transcript, turn, waitForState } from './support.ts'

let svc: TestService | undefined
const grandchildren: number[] = []
afterEach(async () => {
  await svc?.close()
  svc = undefined
  for (const pid of grandchildren.splice(0)) if (running(pid)) process.kill(pid, 'SIGKILL')
})

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('a new session starts idle and is listed for its worktree', async () => {
  ;({ svc } = await bootWithAgents())
  const worktree = await primaryWorktree(svc)
  const session = await newSession(svc, worktree)
  expect(session).toMatchObject({ worktreeId: worktree.id, title: 'session 1', state: 'idle', closedAt: null })
  expect(((await svc.get(`/v1/sessions?worktreeId=${worktree.id}`)).body as Session[]).map((s) => s.id)).toEqual([session.id])
  expect((await newSession(svc, worktree)).title).toBe('session 2')
})

test('the agent runs in the worktree folder', async () => {
  ;({ svc } = await bootWithAgents())
  const worktree = await primaryWorktree(svc)
  const session = await newSession(svc, worktree)
  const events = await turn(svc, session.id, 'echo hi')
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: `cwd=${worktree.path}` }))
})

test('a prompt streams a reply into one message and returns to idle', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  const stream = await svc.events()
  await prompt(svc, session.id, 'echo hello world')
  await stream.next((m) => m.channel === 'agents:session' && (m.payload as Session).state === 'running')
  await waitForState(svc, session.id, 'idle')
  const events = await transcript(svc, session.id)
  expect(events.filter((e) => e.type === 'user_message')).toEqual([{ type: 'user_message', text: 'echo hello world' }])
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'hello world' }))
  stream.close()
})

test('tool calls fold their updates and carry diff stats', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  const events = await turn(svc, session.id, 'tool')
  const tools = events.filter((e): e is Extract<AgentEvent, { type: 'tool' }> => e.type === 'tool')
  expect(tools).toHaveLength(2)
  expect(tools[0]!.tool).toMatchObject({ id: 't1', title: 'Read README.md', kind: 'read', status: 'completed', output: '# hello', path: 'README.md' })
  expect(tools[1]!.tool).toMatchObject({ id: 't2', kind: 'edit', additions: 2, deletions: 1, path: 'src/a.ts' })
  expect(events).toContainEqual(expect.objectContaining({ type: 'file_change', path: 'src/a.ts', changeId: 't2' }))
})

test('a tool call keeps a file path, and its line, only when it names a file', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  const events = await turn(svc, session.id, 'files')
  const tools = events.flatMap((e) => (e.type === 'tool' ? [e.tool] : []))
  expect(tools.map((t) => [t.id, t.filePath ?? null, t.line ?? null])).toEqual([
    ['f1', '/tmp/q.sql', 3],
    ['f2', '/repo/src/a.ts', 7],
    ['f3', '/repo/nb.ipynb', null],
    ['f4', null, null],
    ['f5', null, null],
    ['f6', null, null],
    ['f7', null, null],
  ])
  expect(tools.map((t) => t.path)).toEqual(['/tmp/q.sql', '/repo/src/a.ts', '/repo/nb.ipynb', 'cat /tmp/q.sql', '/repo/src', '/repo/src', 'https://example.com/a.ts'])
})

test('plans are recorded', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  const events = await turn(svc, session.id, 'plan')
  expect(events).toContainEqual({
    type: 'plan',
    entries: [
      { id: 'plan-0', text: 'Read', status: 'completed' },
      { id: 'plan-1', text: 'Write', status: 'in_progress' },
      { id: 'plan-2', text: 'Test', status: 'pending' },
    ],
  })
})

test('a permission request puts the session in needs_input until answered', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'permission')
  await waitForState(svc, session.id, 'needs_input')
  const request = (await transcript(svc, session.id)).find((e): e is Extract<AgentEvent, { type: 'request' }> => e.type === 'request')!
  expect(request).toMatchObject({ kind: 'permission', title: 'Run rm -rf build', options: [{ id: 'allow', label: 'Allow' }, { id: 'reject', label: 'Reject' }] })

  expect((await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { optionId: 'allow' })).status).toBe(204)
  await waitForState(svc, session.id, 'idle')
  const events = await transcript(svc, session.id)
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'chose allow' }))
  expect(events.find((e) => e.type === 'request')).toMatchObject({ resolution: { optionId: 'allow' } })
})

test('a question is answered with the chosen option', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'question')
  await waitForState(svc, session.id, 'needs_input')
  const request = (await transcript(svc, session.id)).find((e): e is Extract<AgentEvent, { type: 'request' }> => e.type === 'request')!
  expect(request).toMatchObject({ kind: 'question', questions: [{ id: 'when', options: [{ id: 'blur' }, { id: 'submit' }] }] })
  await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { answers: { when: 'submit' } })
  await waitForState(svc, session.id, 'idle')
  expect(await transcript(svc, session.id)).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'answer {"when":"submit"}' }))
})

test('answering a request that is no longer pending is refused', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'echo x')
  expect((await svc.post(`/v1/sessions/${session.id}/requests/nope`, { optionId: 'allow' })).status).toBe(409)
})

test('cancel interrupts a running turn', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  expect((await svc.post(`/v1/sessions/${session.id}/cancel`)).status).toBe(204)
  await waitForState(svc, session.id, 'idle')
  expect((await transcript(svc, session.id)).at(-1)).toEqual({ type: 'turn_completed', stopReason: 'cancelled' })
})

test('a failed turn puts the session in error, and the next turn clears it', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'fail')
  await waitForState(svc, session.id, 'error')
  expect((await transcript(svc, session.id)).at(-1)).toMatchObject({ type: 'error', code: 'agent_failed' })
  await turn(svc, session.id, 'echo ok')
  await waitForState(svc, session.id, 'idle')
})

test('an agent that crashes mid-turn marks the session errored and restarts on the next prompt', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await prompt(svc, session.id, 'crash')
  await waitForState(svc, session.id, 'error')
  const errors = (await transcript(svc, session.id)).filter((e) => e.type === 'error')
  expect(errors).toEqual([expect.objectContaining({ message: expect.stringMatching(/exited with code 3/) })])
  const events = await turn(svc, session.id, 'echo back')
  expect(events).toContainEqual(expect.objectContaining({ type: 'assistant_message', text: 'back' }))
})

test('the agent can set the session title', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'title Fix the checkout')
  expect(((await svc.get('/v1/sessions')).body as Session[])[0]!.title).toBe('Fix the checkout')
})

test('sessions can be renamed and closed', async () => {
  ;({ svc } = await bootWithAgents())
  const session = await newSession(svc, await primaryWorktree(svc))
  expect((await svc.patch(`/v1/sessions/${session.id}`, { title: 'mine' })).body.title).toBe('mine')
  const closed = (await svc.post(`/v1/sessions/${session.id}/close`)).body as Session
  expect(closed.closedAt).toEqual(expect.any(Number))
  expect((await svc.post(`/v1/sessions/${session.id}/prompt`, { text: 'echo x' })).status).toBe(409)
})

test('closing a session stops everything its agent started, not just the agent', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'gouda-grandchild-')), 'pid')
  ;({ svc } = await bootWithAgents({ agentEnv: { FAKE_AGENT_GRANDCHILD: pidFile } }))
  const session = await newSession(svc, await primaryWorktree(svc))
  await turn(svc, session.id, 'echo hi')
  const grandchild = await waitFor(async () => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')))
  grandchildren.push(grandchild)
  expect(running(grandchild)).toBe(true)

  await svc.post(`/v1/sessions/${session.id}/close`)
  await waitFor(async () => !running(grandchild))
})

test('an agent that crashes takes what it started with it', async () => {
  const pidFile = join(mkdtempSync(join(tmpdir(), 'gouda-grandchild-')), 'pid')
  ;({ svc } = await bootWithAgents({ agentEnv: { FAKE_AGENT_GRANDCHILD: pidFile } }))
  const session = await newSession(svc, await primaryWorktree(svc))
  const grandchild = await waitFor(async () => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')))
  grandchildren.push(grandchild)

  await prompt(svc, session.id, 'crash')
  await waitForState(svc, session.id, 'error')
  await waitFor(async () => !running(grandchild), 5_000)
})

test('a missing claude CLI is reported in the transcript', async () => {
  ;({ svc } = await bootWithAgents({ launch: {} }))
  await svc.patch('/v1/settings', { claudePath: '/nope/claude' })
  const session = await newSession(svc, await primaryWorktree(svc))
  await waitForState(svc, session.id, 'error')
  const events = await transcript(svc, session.id)
  expect(events.at(-1)).toMatchObject({ type: 'error', code: 'harness_unavailable' })
  expect((events.at(-1) as { message: string }).message).toContain('/nope/claude')
})

test('archiving a worktree stops its sessions and new sessions are refused', async () => {
  ;({ svc } = await bootWithAgents())
  const project = await addProject(svc, await initRepo())
  const worktree = await createWorktree(svc, project, { name: 'feature' })
  const session = await newSession(svc, worktree)
  await prompt(svc, session.id, 'wait')
  await waitForState(svc, session.id, 'running')
  expect((await svc.post(`/v1/worktrees/${worktree.id}/archive`)).status).toBe(200)
  await waitForState(svc, session.id, 'idle')
  expect((await svc.post(`/v1/worktrees/${worktree.id}/sessions`)).status).toBe(409)
})

test('deleting an archived worktree removes its sessions', async () => {
  ;({ svc } = await bootWithAgents())
  const project = await addProject(svc, await initRepo())
  const worktree = await createWorktree(svc, project, { name: 'feature' })
  await newSession(svc, worktree)
  await svc.post(`/v1/worktrees/${worktree.id}/archive`)
  await svc.del(`/v1/worktrees/${worktree.id}`)
  await waitFor(async () => ((await svc!.get(`/v1/sessions?worktreeId=${worktree.id}`)).body as Session[]).length === 0)
})

test('removing a project stops and forgets the sessions in all its worktrees', async () => {
  ;({ svc } = await bootWithAgents())
  const project = await addProject(svc, await initRepo())
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const primary = ((await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]).find((w) => w.isPrimary)!
  const onPrimary = await newSession(svc, primary)
  const onFeature = await newSession(svc, feature)
  await prompt(svc, onFeature.id, 'wait')
  await waitForState(svc, onFeature.id, 'running')
  expect((await svc.del(`/v1/projects/${project.id}`)).status).toBe(204)
  expect((await svc.get('/v1/sessions')).body).toEqual([])
  expect((await svc.get(`/v1/sessions/${onPrimary.id}/events`)).status).toBe(404)
})
