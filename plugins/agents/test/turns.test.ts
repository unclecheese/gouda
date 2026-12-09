import { afterEach, expect, test } from 'vitest'
import type { Project, Session, Usage } from '@gouda/protocol/domain.ts'
import { createWorktree, waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { AgentEventRecord } from '../src/contract/events.ts'
import type { TurnRequest } from '../src/contract/turns.ts'
import { bootWithAgents, newSession, primaryWorktree, promptsReceived, sessionStarts, sessionState, transcript, turn } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const origin = { kind: 'workflow', runId: 'run-1', stepId: 'plan' } as const
const sessions = async () => (await svc!.get('/v1/sessions')).body as Session[]

async function boot(agentEnv?: Record<string, string>) {
  const booted = await bootWithAgents({ agentEnv })
  svc = booted.svc
  const worktree = await primaryWorktree(booted.svc)
  const request = (prompt: string, extra: Partial<TurnRequest> = {}): TurnRequest => ({
    worktreeId: worktree.id, prompt, title: 'Plan · Ship it', origin, signal: new AbortController().signal, ...extra,
  })
  return { ...booted, worktree, request }
}

test('a turn runs in a new session tagged with its origin, and resolves with the final message', async () => {
  const { agents, agentState, request, worktree } = await boot()
  const seen: AgentEventRecord[] = []

  const result = await agents.executeTurn(request('echo the plan is ready', { onEvent: (record) => seen.push(record) }))

  expect(result).toEqual({ status: 'ok', text: 'the plan is ready', structured: null, sessionId: expect.any(String), usage: expect.any(Object) })
  expect(await sessions()).toEqual([expect.objectContaining({ id: result.sessionId, worktreeId: worktree.id, title: 'Plan · Ship it', origin })])
  expect(promptsReceived(agentState).map((p) => p.text)).toEqual(['echo the plan is ready'])
  expect(seen.map((r) => r.event)).toContainEqual({ type: 'user_message', text: 'echo the plan is ready' })
  expect(seen.at(-1)!.event).toMatchObject({ type: 'turn_completed', stopReason: 'end_turn' })
})

test('a session a person starts has no origin', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)
  expect(session).not.toHaveProperty('origin')
})

test('Claude can’t retitle a workflow session', async () => {
  const { agents, request } = await boot()
  const { sessionId } = await agents.executeTurn(request('title Something else'))
  expect((await sessions()).find((s) => s.id === sessionId)!.title).toBe('Plan · Ship it')
})

test('a turn given a session continues it, reopening it if it was closed', async () => {
  const { svc, agents, agentState, request } = await boot()
  const first = await agents.executeTurn(request('echo one'))
  await svc.post(`/v1/sessions/${first.sessionId}/close`)

  const second = await agents.executeTurn(request('history', { sessionId: first.sessionId }))

  expect(second).toMatchObject({ status: 'ok', text: 'seen 2', sessionId: first.sessionId })
  expect(await sessions()).toEqual([expect.objectContaining({ id: first.sessionId, closedAt: null })])
  const [a, b] = promptsReceived(agentState)
  expect(b!.sessionId).toBe(a!.sessionId)
})

test('aborting the signal cancels the turn', async () => {
  const { svc, agents, request } = await boot()
  const controller = new AbortController()
  const pending = agents.executeTurn(request('wait', { signal: controller.signal }))
  const session = await waitFor(async () => (await sessions())[0])
  await waitFor(async () => (await sessionState(svc, session.id)) === 'running')

  controller.abort()

  expect(await pending).toMatchObject({ status: 'cancelled', sessionId: session.id })
  expect((await transcript(svc, session.id)).at(-1)).toEqual({ type: 'turn_completed', stopReason: 'cancelled' })
})

test('a second turn waited on in a session already running one is refused, and the first keeps hearing its turn', async () => {
  const { agents, request } = await boot()
  const controller = new AbortController()
  const seen: AgentEventRecord[] = []
  const first = agents.executeTurn(request('wait', { signal: controller.signal, onEvent: (record) => seen.push(record) }))
  const session = await waitFor(async () => (await sessions())[0])
  await waitFor(async () => (await sessionState(svc!, session.id)) === 'running')

  expect(await agents.executeTurn(request('echo x', { sessionId: session.id }))).toMatchObject({
    status: 'error', sessionId: session.id, error: 'Another caller is already waiting on a turn in that session.',
  })

  controller.abort()
  expect(await first).toMatchObject({ status: 'cancelled' })
  expect(seen.at(-1)!.event).toEqual({ type: 'turn_completed', stopReason: 'cancelled' })
})

test('a turn resolves even when its listener throws', async () => {
  const { agents, request } = await boot()
  const result = await agents.executeTurn(request('echo hi', {
    onEvent: (record) => {
      if (record.event.type !== 'user_message') throw new Error('listener broke')
    },
  }))
  expect(result).toMatchObject({ status: 'error', error: 'listener broke' })
})

test('a turn can be held to looking, which the session starts with', async () => {
  const { agents, agentState, request } = await boot()
  await agents.executeTurn(request('echo hi', { readOnly: true }))
  expect(sessionStarts(agentState).map((start) => start.meta?.claudeCode?.options)).toEqual([{ tools: ['Read', 'Grep', 'Glob'], allowedTools: expect.any(Array), strictMcpConfig: true }])
})

test('stopping a run’s sessions ends their Claude processes, and the next turn picks the session back up', async () => {
  const { agents, agentState, request } = await boot()
  const first = await agents.executeTurn(request('echo one'))
  await agents.executeTurn(request('echo elsewhere', { origin: { ...origin, runId: 'run-2' } }))

  await agents.stopRunSessions('run-1')

  expect(await agents.executeTurn(request('history', { sessionId: first.sessionId }))).toMatchObject({ status: 'ok', text: 'seen 2' })
  expect(sessionStarts(agentState).map((start) => start.method)).toEqual(['new', 'new', 'load'])
  expect((await sessions()).every((session) => session.closedAt == null)).toBe(true)
})

test('a run’s open sessions are listed by worktree with when they were last used, and closing them in one worktree reopens one for its next turn', async () => {
  const { svc, agents, request, worktree } = await boot()
  const project = ((await svc.get('/v1/projects')).body as Project[]).find((candidate) => candidate.id === worktree.projectId)!
  const review = await createWorktree(svc, project, { name: 'review' })
  const before = Date.now()
  const first = await agents.executeTurn(request('echo one'))
  await agents.executeTurn(request('echo two'))
  const reviewing = await agents.executeTurn(request('echo reviewed', { worktreeId: review.id }))
  await agents.executeTurn(request('echo elsewhere', { origin: { ...origin, runId: 'run-2' } }))

  const open = agents.openRunSessions()
  expect(open.map((run) => `${run.runId} ${run.worktreeId}`).sort()).toEqual([`run-1 ${review.id}`, `run-1 ${worktree.id}`, `run-2 ${worktree.id}`].sort())
  expect(open.every((run) => run.activeAt >= before)).toBe(true)

  await agents.closeRunSessions('run-1', worktree.id)

  const closed = (await sessions()).filter((session) => session.closedAt != null).map((session) => session.id)
  expect(closed).toHaveLength(2)
  expect(closed).not.toContain(reviewing.sessionId)
  expect(agents.openRunSessions().map((run) => `${run.runId} ${run.worktreeId}`).sort()).toEqual([`run-1 ${review.id}`, `run-2 ${worktree.id}`].sort())
  expect(await agents.executeTurn(request('echo again', { sessionId: first.sessionId }))).toMatchObject({ status: 'ok', text: 'again' })
  expect((await sessions()).find((session) => session.id === first.sessionId)?.closedAt).toBeNull()
})

test('closing a run’s sessions leaves one that’s still working open', async () => {
  const { agents, request, worktree } = await boot()
  const waiting = agents.executeTurn(request('wait'))
  await waitFor(async () => (await sessions()).find((session) => session.state === 'running'))

  await agents.closeRunSessions('run-1', worktree.id)

  expect((await sessions()).map((session) => session.closedAt)).toEqual([null])
  await agents.stopRunSessions('run-1')
  await waiting
})

test('a turn waited on once the service has closed says the plugin has not started', async () => {
  const { svc: service, agents, request } = await boot()
  await service.close()
  svc = undefined
  await expect(agents.executeTurn(request('echo hi'))).rejects.toThrow('The agents plugin has not started.')
})

test('a failed turn resolves as an error with the reason', async () => {
  const { agents, request } = await boot()
  expect(await agents.executeTurn(request('fail'))).toMatchObject({ status: 'error', error: 'Internal error' })
})

test('a session that can’t take the turn resolves as an error', async () => {
  const { svc, agents, request, worktree } = await boot()
  expect(await agents.executeTurn(request('   '))).toMatchObject({ status: 'error', error: 'Say something first.' })
  expect(await agents.executeTurn(request('echo x', { sessionId: 'nope' }))).toMatchObject({ status: 'error', sessionId: 'nope' })

  const busy = await newSession(svc, worktree)
  await turn(svc, busy.id, 'echo warm')
  await svc.post(`/v1/sessions/${busy.id}/prompt`, { text: 'wait' })
  await waitFor(async () => (await sessionState(svc, busy.id)) === 'running')
  expect(await agents.executeTurn(request('echo x', { sessionId: busy.id }))).toMatchObject({ status: 'error', error: expect.stringMatching(/still working/) })
  await svc.post(`/v1/sessions/${busy.id}/cancel`)
})

const verdict = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }

/** What the fake agent says each turn spent. Claude counts cache reads and writes apart from the rest of what it read. */
const SPEND = { FAKE_AGENT_USAGE: JSON.stringify({ input: 1000, cachedRead: 3000, cachedWrite: 500, output: 400, cost: 0.25 }) }
const TURN_SPEND = { inputTokens: 1500, cacheReadTokens: 3000, outputTokens: 400, costUsd: 0.25, turns: 1 }

test('a turn says what it spent: what Claude read afresh or cached, what it read from the cache, what it wrote, and the cost of that turn alone', async () => {
  const { agents, request } = await boot(SPEND)

  const first = await agents.executeTurn(request('echo one'))
  const second = await agents.executeTurn(request('echo two', { sessionId: first.sessionId }))

  expect(first.usage).toEqual(TURN_SPEND)
  expect(second.usage).toEqual(TURN_SPEND)
})

test('a turn that failed or was cancelled still says what it spent', async () => {
  const { agents, request } = await boot(SPEND)
  expect((await agents.executeTurn(request('fail'))).usage).toEqual({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 })
  expect((await agents.executeTurn(request('   '))).usage).toEqual({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 })
})

test('what Claude reports a turn spent after the turn has ended goes to that turn and its session as it arrives', async () => {
  const { agents, request } = await boot({ ...SPEND, FAKE_AGENT_LATE_COST: '0.1' })
  const late: Partial<Usage>[] = []

  const result = await agents.executeTurn(request('echo one', { onLateUsage: (usage) => late.push(usage) }))

  expect(result.usage).toEqual(TURN_SPEND)
  await waitFor(async () => late.length > 0)
  expect(late).toEqual([{ costUsd: expect.closeTo(0.1, 6) }])
  expect((await sessions()).find((session) => session.id === result.sessionId)!.usage!.costUsd).toBeCloseTo(0.35, 6)
})

test('a turn told to carry on counts what the reminders spent, as one turn', async () => {
  const { agents, request } = await boot(SPEND)
  const result = await agents.executeTurn(request('slowjson {"verdict":"fail"}', { schema: verdict }))
  expect(result.usage).toEqual({ inputTokens: 3000, cacheReadTokens: 6000, outputTokens: 800, costUsd: 0.5, turns: 1 })
})

test('a turn with a schema is told to end with a fenced json block, and resolves with the value', async () => {
  const { agents, agentState, request } = await boot()

  const result = await agents.executeTurn(request('json {"verdict":"pass"}', { schema: verdict }))

  expect(result).toMatchObject({ status: 'ok', structured: { verdict: 'pass' }, text: expect.stringContaining('```json') })
  const [sent] = promptsReceived(agentState).map((p) => p.text)
  expect(sent).toContain('end your final response with exactly one fenced `json` block')
  expect(sent).toContain(JSON.stringify(verdict))
})

test('a turn that ends without its block is told to carry on, and the block it then gives is the value', async () => {
  const { agents, agentState, request } = await boot()

  const result = await agents.executeTurn(request('slowjson {"verdict":"fail"}', { schema: verdict }))

  expect(result).toMatchObject({ status: 'ok', structured: { verdict: 'fail' } })
  const prompts = promptsReceived(agentState)
  expect(prompts).toHaveLength(2)
  expect(prompts[1]!.text).toMatch(/^Your turn ended before the fenced `json` result block/)
  expect(prompts[1]!.sessionId).toBe(prompts[0]!.sessionId)
})

test('a turn still without its block after two reminders is malformed', async () => {
  const { agents, agentState, request } = await boot()

  const result = await agents.executeTurn(request('nojson', { schema: verdict }))

  expect(result).toMatchObject({ status: 'malformed', structured: null, text: 'Nothing to show yet.', error: expect.stringMatching(/json/) })
  expect(promptsReceived(agentState)).toHaveLength(3)
})

test('a block that doesn’t match the schema counts as missing, and Claude is told why', async () => {
  const { agents, agentState, request } = await boot()
  const result = await agents.executeTurn(request('json {"verdict":3}', { schema: verdict }))
  expect(result.status).toBe('malformed')
  const prompts = promptsReceived(agentState)
  expect(prompts).toHaveLength(3)
  expect(prompts[1]!.text).toMatch(/^Your turn ended with a fenced `json` block that doesn't match the result schema:\n\n.*expected string.*\n.*verdict/)
})

test('a turn that ends without a reply is told to carry on', async () => {
  const { agents, agentState, request } = await boot()
  const { sessionId } = await agents.executeTurn(request('echo warm'))
  const result = await agents.executeTurn(request('plan', { sessionId }))
  expect(result).toMatchObject({ status: 'ok', text: 'Nothing to show yet.' })
  expect(promptsReceived(agentState)[2]!.text).toMatch(/^Your turn ended without a final message/)
})

test('a refusal ends the turn without reminders', async () => {
  const { agents, agentState, request } = await boot()
  const result = await agents.executeTurn(request('refuse', { schema: verdict }))
  expect(result).toMatchObject({ status: 'refused', error: expect.stringMatching(/declined/) })
  expect(promptsReceived(agentState)).toHaveLength(1)
})

test('a schema nothing can be checked against is refused before a session starts', async () => {
  const { agents, request } = await boot()
  expect(await agents.executeTurn(request('json {}', { schema: { type: 'nonsense' } }))).toMatchObject({ status: 'error', error: expect.stringMatching(/schema/) })
  expect(await sessions()).toEqual([])
})

test('material and the worktree’s selected context follow the prompt, and stay out of the system prompt', async () => {
  const booted = await bootWithAgents({
    sections: [{
      id: 'notes', label: 'Notes', order: 10, defaultIncluded: true, budget: { overflow: 'truncate-tail' },
      items: () => [{ id: 'n1', kind: 'note', label: 'Plan' }],
      format: (items) => items.map((item) => `## Notes\n- ${item.label}`).join('\n'),
    }],
  })
  svc = booted.svc
  const worktree = await primaryWorktree(booted.svc)

  await booted.agents.executeTurn({
    worktreeId: worktree.id, prompt: 'echo hi', title: 'Plan', origin, signal: new AbortController().signal,
    context: [{ label: 'Output of Plan', content: 'the plan' }],
  })

  const [sent] = promptsReceived(booted.agentState).map((p) => p.text)
  expect(sent).toMatch(/^echo hi\n\n## Output of Plan\n<pasted_content id="\w+">\nthe plan\n<\/pasted_content id="\w+">\n\n# Worktree: .*\n\n## Notes\n- Plan$/)
  expect(sessionStarts(booted.agentState).map((start) => start.meta?.systemPrompt)).toEqual([undefined])
})
