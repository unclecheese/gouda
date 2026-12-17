import { expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord } from '@gouda/plugin-agents/contract/events.ts'
import { agentProcesses, alive, promptsReceived, sessionStarts, sessionState, transcript } from '@gouda/plugin-agents/test/support.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { WorkflowRun } from '../src/contract.ts'
import type { WorkflowsPlugin } from '../src/server/plugin.ts'
import { boot as bootService, type BootOptions } from './support.ts'

/** Fails its step once the test says so, to halt a run while another step is mid-turn. */
function haltingKind() {
  let halt!: () => void
  const halted = new Promise<void>((resolve) => (halt = resolve))
  return {
    halt,
    register(plugin: WorkflowsPlugin) {
      plugin.register('test:halt', {
        describe: { label: 'Halt', description: 'Fails when told to.', icon: 'x', fields: [], output: { description: 'Nothing.' } },
        handler: async () => {
          await halted
          return { status: 'failed', error: 'halted' }
        },
      })
    },
  }
}

async function boot(options: BootOptions = {}) {
  const halting = haltingKind()
  const booted = await bootService({
    ...options,
    agents: true,
    plugins: (workflows) => {
      halting.register(workflows)
      return []
    },
  })
  return { ...booted, halt: halting.halt }
}

const sessionsOf = async (svc: TestService) => (await svc.get('/v1/sessions')).body as Session[]

test('an agent step runs its prompt in a session of its own, and its output is Claude’s final message', async () => {
  const { svc, agentState, worktree, write, start, settled } = await boot()
  write('plan', 'format_version = 1\nname = "Ship it"\n[[steps]]\nid = "plan"\nname = "Plan"\nkind = "agent"\nprompt = "echo the plan is ready"\n')

  const run = await settled(await start('repo:plan'))

  expect(run.status).toBe('done')
  const [step] = run.steps
  expect(step).toMatchObject({ stepId: 'plan', status: 'done', result: 'the plan is ready', sessionId: expect.any(String) })
  expect(promptsReceived(agentState).map((p) => p.text)).toEqual(['echo the plan is ready'])
  expect(await sessionsOf(svc)).toEqual([expect.objectContaining({
    id: step!.sessionId, worktreeId: worktree.id, title: 'Plan · Ship it', origin: { kind: 'workflow', runId: run.id, stepId: 'plan' },
  })])
})

test('a turn that fails fails the step and halts the run', async () => {
  const { svc, write, start, settled } = await boot()
  write('broken', 'format_version = 1\nname = "Broken"\n[[steps]]\nid = "a"\nname = "Try"\nprompt = "fail"\n[[steps]]\nid = "b"\nname = "Never"\nprompt = "echo no"\n')

  const run = await settled(await start('repo:broken'))

  expect(run.status).toBe('failed')
  expect(run.error).toBe("Step 'Try': Internal error")
  expect(run.steps.map((s) => [s.stepId, s.status])).toEqual([['a', 'failed'], ['b', 'pending']])
  expect(run.steps[0]!.sessionId).toEqual(expect.any(String))
  expect(await sessionsOf(svc)).toHaveLength(1)
})

test('a retry with an edited prompt is another turn in the step’s session, and the run keeps what was first asked', async () => {
  const { svc, agentState, write, start, settled } = await boot()
  write('broken', 'format_version = 1\nname = "Broken"\n[[steps]]\nid = "a"\nname = "Try"\nprompt = "fail"\n[[steps]]\nid = "b"\nname = "Next"\nprompt = "echo next"\n')
  const runId = await start('repo:broken')
  const sessionId = (await settled(runId)).steps[0]!.sessionId

  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a', prompt: 'fail harder' })).toEqual({ status: 200, body: { ok: true } })
  expect((await settled(runId)).status).toBe('failed')
  expect(await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a', prompt: 'history' })).toEqual({ status: 200, body: { ok: true } })
  const run = await settled(runId)

  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ status: 'done', result: 'seen 3', sessionId, inputs: { prompt: 'history', originalPrompt: 'fail' } })
  expect(run.def.steps.map((s) => s.prompt)).toEqual(['history', 'echo next'])
  const prompts = promptsReceived(agentState)
  expect(prompts.map((p) => p.text.split('\n', 1)[0])).toEqual(['fail', 'fail harder', 'history', 'echo next'])
  expect(new Set(prompts.slice(0, 3).map((p) => p.sessionId)).size).toBe(1)
  expect(await sessionsOf(svc)).toHaveLength(2)
})

test('a run that ends stops the Claude processes behind its sessions, and a retry starts its step’s again', async () => {
  const { svc, agentState, write, start, settled } = await boot()
  write('broken', 'format_version = 1\nname = "Broken"\n[[steps]]\nid = "a"\nname = "Plan"\nprompt = "echo planned"\n[[steps]]\nid = "b"\nname = "Try"\nprompt = "fail"\n')
  const runId = await start('repo:broken')
  expect((await settled(runId)).status).toBe('failed')
  expect(sessionStarts(agentState).map((s) => s.method)).toEqual(['new', 'new'])

  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'b', prompt: 'history' })).status).toBe(200)
  const run = await settled(runId)

  expect(run.status).toBe('done')
  expect(run.steps[1]).toMatchObject({ status: 'done', result: 'seen 2' })
  expect(sessionStarts(agentState).map((s) => s.method)).toEqual(['new', 'new', 'load'])
})

test('a run parked at a gate stops its idle step’s Claude, and carries on once the gate is answered', async () => {
  const { svc, agentState, write, start, until, settled } = await boot({ idleMs: 100 })
  write('ship', 'format_version = 1\nname = "Ship"\n[[steps]]\nid = "plan"\nname = "Plan"\nprompt = "echo planned"\n[[steps]]\nid = "ok"\nname = "Approve"\nkind = "gate-human"\nafter = ["plan"]\n[[steps]]\nid = "build"\nname = "Build"\nprompt = "echo built"\nafter = ["ok"]\n')
  const runId = await start('repo:ship')
  const gated = await until(runId, (run) => run.status === 'gated')
  const pids = agentProcesses(agentState).map((p) => p.pid)
  expect(pids).toHaveLength(1)

  await waitFor(async () => !pids.some(alive))
  expect(await sessionState(svc, gated.steps[0]!.sessionId!)).toBe('idle')
  expect((await svc.post(`/v1/workflow-runs/${runId}/gate`, { stepId: 'ok', approved: true })).status).toBe(200)

  const run = await settled(runId)
  expect(run.status).toBe('done')
  expect(run.steps[2]).toMatchObject({ status: 'done', result: 'built' })
})

for (const [posture, run] of [['gated', 'a gated run'], ['autonomous', 'even an autonomous run']]) {
  test(`an agent step that asks permission in ${run} tells you, waits for your answer, and carries on with it`, async () => {
    const { svc, worktree, write, start, settled, read } = await boot()
    write('ask', `format_version = 1\nname = "Ask"\nposture = "${posture}"\n[[steps]]\nid = "clean"\nname = "Clean"\nprompt = "permission"\n`)
    const events = await svc.events()

    const runId = await start('repo:ask')
    const notice = await events.next((m) => m.channel === 'workflows:notice')
    events.close()
    expect(notice.payload).toEqual({ worktreeId: worktree.id, runId, stepId: 'clean', kind: 'gate', message: 'Ask needs you: Clean' })
    const session = await waitFor(async () => (await sessionsOf(svc))[0])
    const request = await waitFor(async () => (await svc.get(`/v1/sessions/${session.id}/events`)).body as AgentEventRecord[])
      .then((records) => records.find((r) => r.event.type === 'request')!.event as { requestId: string })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect((await read(runId)).steps[0]!.status).toBe('running')

    expect((await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { optionId: 'allow' })).status).toBe(204)

    const settledRun = await settled(runId)
    expect(settledRun.status).toBe('done')
    expect(settledRun.steps[0]!.result).toBe('chose allow')
  })
}

test('stopping a run cancels the turn its agent step is waiting on', async () => {
  const { svc, write, start, halt, settled } = await boot()
  write('race', [
    'format_version = 1', 'name = "Race"',
    '[[steps]]', 'id = "think"', 'name = "Think"', 'prompt = "wait"', 'after = []',
    '[[steps]]', 'id = "stop"', 'name = "Stop"', 'kind = "test:halt"', 'after = []',
  ].join('\n'))
  const runId = await start('repo:race')
  const session = await waitFor(async () => (await sessionsOf(svc))[0])
  await waitFor(async () => (await sessionState(svc, session.id)) === 'running')

  halt()

  const run = await settled(runId)
  expect(run.status).toBe('failed')
  expect(run.steps.find((s) => s.stepId === 'think')!.status).toBe('cancelled')
  await waitFor(async () => (await transcript(svc, session.id)).at(-1)?.type === 'turn_completed')
  expect((await transcript(svc, session.id)).at(-1)).toEqual({ type: 'turn_completed', stopReason: 'cancelled' })
  await waitFor(async () => (await sessionState(svc, session.id)) === 'idle')
})

const chain = (inputs?: string) => [
  'format_version = 1', 'name = "Chain"',
  '[[steps]]', 'id = "plan"', 'name = "Plan"', 'prompt = "echo the plan"',
  '[[steps]]', 'id = "build"', 'name = "Build"', 'prompt = "echo building"', ...(inputs ? [`inputs = "${inputs}"`] : []),
].join('\n')

test('by default an agent step reads each upstream output after its prompt', async () => {
  const { agentState, write, start, settled } = await boot()
  write('chain', chain())

  expect((await settled(await start('repo:chain'))).status).toBe('done')

  expect(promptsReceived(agentState)[1]!.text).toMatch(/^echo building\n\n## Output of Plan\n<pasted_content id="\w+">\nthe plan\n<\/pasted_content id="\w+">$/)
})

test('with inputs = "template" or "none", upstream outputs reach Claude only through the prompt', async () => {
  const { agentState, write, start, settled } = await boot()
  write('template', chain('template').replace('echo building', 'echo building on ${steps.plan.output}'))
  write('none', chain('none'))

  await settled(await start('repo:template'))
  await settled(await start('repo:none'))

  expect(promptsReceived(agentState).map((p) => p.text)).toEqual(['echo the plan', 'echo building on the plan', 'echo the plan', 'echo building'])
})

test('the worktree’s selected context follows an agent step’s prompt', async () => {
  const { agentState, write, start, settled } = await boot({
    sections: [{
      id: 'notes', label: 'Notes', order: 10, defaultIncluded: true, budget: { overflow: 'truncate-tail' },
      items: () => [{ id: 'n1', kind: 'note', label: 'Use pnpm' }],
      format: (items) => items.map((item) => `## Notes\n- ${item.label}`).join('\n'),
    }],
  })
  write('chain', chain('none'))

  await settled(await start('repo:chain'))

  const prompts = promptsReceived(agentState).map((p) => p.text)
  expect(prompts).toHaveLength(2)
  for (const text of prompts) expect(text).toMatch(/\n\n# Worktree: .*\n\n## Notes\n- Use pnpm$/)
})

test('an agent step’s Claude reads the worktree’s context through Gouda’s tools, without being asked to allow them', async () => {
  const { svc, agentState, write, start, settled } = await boot({
    sections: [{
      id: 'notes', label: 'Notes', order: 10, defaultIncluded: true, budget: { overflow: 'truncate-tail' },
      items: () => [{ id: 'n1', kind: 'note', label: 'Use pnpm' }],
      format: (items) => items.map((item) => `## Notes\n- ${item.label}`).join('\n'),
    }],
  })
  write('look', 'format_version = 1\nname = "Look"\n[[steps]]\nid = "look"\nname = "Look"\nprompt = "mcp:worktree_context {}"\n')

  const run = await settled(await start('repo:look'))

  expect(sessionStarts(agentState).map((s) => [s.meta?.claudeCode?.options?.allowedTools, s.mcpServers.map((m) => m.name)])).toEqual([[['mcp__gouda__worktree_context', 'mcp__gouda__worktree_create', 'mcp__gouda__mark_unread'], ['gouda']]])
  const calls = (await transcript(svc, run.steps[0]!.sessionId!)).flatMap((e) => (e.type === 'tool' ? [e.tool] : []))
  expect(calls).toEqual([expect.objectContaining({ status: 'completed', title: 'Read worktree context', output: expect.stringMatching(/^# Worktree: .*\n\n## Notes\n- Use pnpm$/) })])
})

const structured = (prompt: string, extra: string[] = []) => [
  'format_version = 1', 'name = "Triage"',
  '[[steps]]', 'id = "judge"', 'name = "Judge"', `prompt = '${prompt}'`,
  `schema_json = '{"type":"object","properties":{"verdict":{"type":"string"}},"required":["verdict"]}'`,
  ...extra,
].join('\n')

test('an agent step with a schema outputs the value from Claude’s json block, which later steps read', async () => {
  const { agentState, write, start, settled } = await boot()
  write('triage', structured('json {"verdict":"ship"}', ['[[steps]]', 'id = "next"', 'name = "Next"', 'prompt = "echo ${steps.judge.output}"', 'inputs = "template"']))

  const run = await settled(await start('repo:triage'))

  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ status: 'done', structured: { verdict: 'ship' } })
  expect(promptsReceived(agentState)[0]!.text).toContain('fenced `json` block')
  expect(run.steps[1]).toMatchObject({ status: 'done', result: '{"verdict":"ship"}' })
})

test('a later step reads one field of a structured output, and fails when the output has no such field', async () => {
  const { write, start, settled } = await boot()
  const reading = (field: string) => structured('json {"verdict":"ship","notes":{"count":3}}', ['[[steps]]', 'id = "next"', 'name = "Next"', `prompt = "echo \${steps.judge.output.${field}}"`, 'inputs = "template"'])
  write('triage', reading('notes.count'))
  expect((await settled(await start('repo:triage'))).steps[1]).toMatchObject({ status: 'done', result: '3' })

  write('triage', reading('commit_count'))
  const run = await settled(await start('repo:triage'))
  expect(run.status).toBe('failed')
  expect(run.steps[1]).toMatchObject({ status: 'failed', error: expect.stringContaining("'${steps.judge.output.commit_count}' reads nothing") })
})

test('an agent step still without its json block after two reminders is malformed, and fails the run', async () => {
  const { agentState, write, start, settled } = await boot()
  write('triage', structured('nojson'))

  const run = await settled(await start('repo:triage'))

  expect(run.status).toBe('failed')
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: 'Claude ended its turn without a fenced `json` block matching the schema.' })
  expect(promptsReceived(agentState)).toHaveLength(3)
})

test('a refusal fails the agent step', async () => {
  const { write, start, settled } = await boot()
  write('triage', structured('refuse'))

  const run = await settled(await start('repo:triage'))

  expect(run.status).toBe('failed')
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: "Claude declined this request. Rephrase the step's prompt." })
})

const SPEND = { FAKE_AGENT_USAGE: JSON.stringify({ input: 1000, output: 400, cost: 0.25 }) }
const NOTHING = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 }

test('each agent step records what its turns spent, reminders included, and the run adds them up', async () => {
  const { svc, worktree, write, start, settled } = await boot({ agentEnv: SPEND })
  write('triage', structured('slowjson {"verdict":"ship"}', [
    '[[steps]]', 'id = "next"', 'name = "Next"', 'prompt = "echo next"',
    '[[steps]]', 'id = "note"', 'name = "Note"', 'kind = "test:scripted"', '[steps.with]', 'say = "noted"',
  ]))

  const run = await settled(await start('repo:triage'))

  expect(run.status).toBe('done')
  expect(run.steps.map((s) => [s.stepId, s.usage])).toEqual([
    ['judge', { inputTokens: 2000, cacheReadTokens: 0, outputTokens: 800, costUsd: 0.5, turns: 1 }],
    ['next', { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 400, costUsd: 0.25, turns: 1 }],
    ['note', NOTHING],
  ])
  expect(run.usage).toEqual({ inputTokens: 3000, cacheReadTokens: 0, outputTokens: 1200, costUsd: 0.75, turns: 2 })
  const [summary] = (await svc.get(`/v1/worktrees/${worktree.id}/workflow-runs`)).body as WorkflowRun[]
  expect(summary!.usage).toEqual(run.usage)
})

test('a step’s spend carries over its retries', async () => {
  const { svc, write, start, settled } = await boot({ agentEnv: SPEND })
  write('broken', 'format_version = 1\nname = "Broken"\n[[steps]]\nid = "a"\nname = "Try"\nprompt = "fail"\n')
  const runId = await start('repo:broken')
  expect((await settled(runId)).steps[0]!.usage).toEqual({ ...NOTHING, turns: 1 })

  await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a', prompt: 'echo fixed' })
  const run = await settled(runId)

  expect(run.status).toBe('done')
  expect(run.steps[0]!.usage).toEqual({ inputTokens: 1000, cacheReadTokens: 0, outputTokens: 400, costUsd: 0.25, turns: 2 })
  expect(run.usage).toEqual(run.steps[0]!.usage)
})
