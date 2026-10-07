import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import { bootWithAgents, primaryWorktree, promptsReceived, sessionState, transcript } from '@gouda/plugin-agents/test/support.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { WorkflowRunDetail } from '../src/contract.ts'
import { workflowsPlugin, type WorkflowsPlugin } from '../src/server/plugin.ts'

let svc: TestService | undefined
const homes: string[] = []
afterEach(async () => {
  await svc?.close()
  svc = undefined
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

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

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  const halting = haltingKind()
  const booted = await bootWithAgents({
    plugins: (agents) => {
      const workflows = workflowsPlugin({ home, agents })
      halting.register(workflows)
      return [workflows]
    },
  })
  svc = booted.svc
  const worktree = await primaryWorktree(booted.svc)
  const write = (file: string, text: string) => {
    mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
    writeFileSync(join(worktree.path, '.gouda', 'workflows', `${file}.toml`), text)
  }
  const start = async (workflowId: string) => {
    const res = await booted.svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId })
    expect(res.status).toBe(201)
    return (res.body as WorkflowRunDetail).id
  }
  return { ...booted, worktree, write, start, halt: halting.halt }
}

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'safety-rail', 'completed-with-failures'])
const settled = (runId: string) =>
  waitFor(async () => {
    const run = (await svc!.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
    return TERMINAL.has(run.status) ? run : null
  })
const sessions = async () => (await svc!.get('/v1/sessions')).body as Session[]

test('an agent step runs its prompt in a session of its own, and its output is Claude’s final message', async () => {
  const { agentState, worktree, write, start } = await boot()
  write('plan', 'format_version = 1\nname = "Ship it"\n[[steps]]\nid = "plan"\nname = "Plan"\nkind = "agent"\nprompt = "echo the plan is ready"\n')

  const run = await settled(await start('repo:plan'))

  expect(run.status).toBe('done')
  const [step] = run.steps
  expect(step).toMatchObject({ stepId: 'plan', status: 'done', result: 'the plan is ready', sessionId: expect.any(String) })
  expect(promptsReceived(agentState).map((p) => p.text)).toEqual(['echo the plan is ready'])
  expect(await sessions()).toEqual([expect.objectContaining({
    id: step!.sessionId, worktreeId: worktree.id, title: 'Plan · Ship it', origin: { kind: 'workflow', runId: run.id, stepId: 'plan' },
  })])
})

test('a turn that fails fails the step and halts the run', async () => {
  const { write, start } = await boot()
  write('broken', 'format_version = 1\nname = "Broken"\n[[steps]]\nid = "a"\nname = "Try"\nprompt = "fail"\n[[steps]]\nid = "b"\nname = "Never"\nprompt = "echo no"\n')

  const run = await settled(await start('repo:broken'))

  expect(run.status).toBe('failed')
  expect(run.error).toBe("Step 'Try': Internal error")
  expect(run.steps.map((s) => [s.stepId, s.status])).toEqual([['a', 'failed'], ['b', 'pending']])
  expect(run.steps[0]!.sessionId).toEqual(expect.any(String))
  expect(await sessions()).toHaveLength(1)
})

test('a retry with an edited prompt is another turn in the step’s session, and the run keeps what was first asked', async () => {
  const { agentState, write, start } = await boot()
  write('broken', 'format_version = 1\nname = "Broken"\n[[steps]]\nid = "a"\nname = "Try"\nprompt = "fail"\n[[steps]]\nid = "b"\nname = "Next"\nprompt = "echo next"\n')
  const runId = await start('repo:broken')
  const sessionId = (await settled(runId)).steps[0]!.sessionId

  expect(await svc!.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a', prompt: 'fail harder' })).toEqual({ status: 200, body: { ok: true } })
  expect((await settled(runId)).status).toBe('failed')
  expect(await svc!.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'a', prompt: 'history' })).toEqual({ status: 200, body: { ok: true } })
  const run = await settled(runId)

  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ status: 'done', result: 'seen 3', sessionId, inputs: { prompt: 'history', originalPrompt: 'fail' } })
  expect(run.def.steps.map((s) => s.prompt)).toEqual(['history', 'echo next'])
  const prompts = promptsReceived(agentState)
  expect(prompts.map((p) => p.text.split('\n', 1)[0])).toEqual(['fail', 'fail harder', 'history', 'echo next'])
  expect(new Set(prompts.slice(0, 3).map((p) => p.sessionId)).size).toBe(1)
  expect(await sessions()).toHaveLength(2)
})

test('stopping a run cancels the turn its agent step is waiting on', async () => {
  const { write, start, halt } = await boot()
  write('race', [
    'format_version = 1', 'name = "Race"',
    '[[steps]]', 'id = "think"', 'name = "Think"', 'prompt = "wait"', 'after = []',
    '[[steps]]', 'id = "stop"', 'name = "Stop"', 'kind = "test:halt"', 'after = []',
  ].join('\n'))
  const runId = await start('repo:race')
  const session = await waitFor(async () => (await sessions())[0])
  await waitFor(async () => (await sessionState(svc!, session.id)) === 'running')

  halt()

  const run = await settled(runId)
  expect(run.status).toBe('failed')
  expect(run.steps.find((s) => s.stepId === 'think')!.status).toBe('cancelled')
  await waitFor(async () => (await transcript(svc!, session.id)).at(-1)?.type === 'turn_completed')
  expect((await transcript(svc!, session.id)).at(-1)).toEqual({ type: 'turn_completed', stopReason: 'cancelled' })
  await waitFor(async () => (await sessionState(svc!, session.id)) === 'idle')
})

const chain = (inputs?: string) => [
  'format_version = 1', 'name = "Chain"',
  '[[steps]]', 'id = "plan"', 'name = "Plan"', 'prompt = "echo the plan"',
  '[[steps]]', 'id = "build"', 'name = "Build"', 'prompt = "echo building"', ...(inputs ? [`inputs = "${inputs}"`] : []),
].join('\n')

test('by default an agent step reads each upstream output after its prompt', async () => {
  const { agentState, write, start } = await boot()
  write('chain', chain())

  expect((await settled(await start('repo:chain'))).status).toBe('done')

  expect(promptsReceived(agentState)[1]!.text).toMatch(/^echo building\n\n## Output of Plan\n<pasted_content id="\w+">\nthe plan\n<\/pasted_content id="\w+">$/)
})

test('with inputs = "template" or "none", upstream outputs reach Claude only through the prompt', async () => {
  const { agentState, write, start } = await boot()
  write('template', chain('template').replace('echo building', 'echo building on ${steps.plan.output}'))
  write('none', chain('none'))

  await settled(await start('repo:template'))
  await settled(await start('repo:none'))

  expect(promptsReceived(agentState).map((p) => p.text)).toEqual(['echo the plan', 'echo building on the plan', 'echo the plan', 'echo building'])
})

test('the worktree’s selected context follows an agent step’s prompt', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  const booted = await bootWithAgents({
    sections: [{
      id: 'notes', label: 'Notes', order: 10, defaultIncluded: true, budget: { overflow: 'truncate-tail' },
      items: () => [{ id: 'n1', kind: 'note', label: 'Use pnpm' }],
      format: (items) => items.map((item) => `## Notes\n- ${item.label}`).join('\n'),
    }],
    plugins: (agents) => [workflowsPlugin({ home, agents })],
  })
  svc = booted.svc
  const worktree = await primaryWorktree(booted.svc)
  mkdirSync(join(worktree.path, '.gouda', 'workflows'), { recursive: true })
  writeFileSync(join(worktree.path, '.gouda', 'workflows', 'chain.toml'), chain('none'))

  const res = await booted.svc.post(`/v1/worktrees/${worktree.id}/workflow-runs`, { workflowId: 'repo:chain' })
  await settled((res.body as WorkflowRunDetail).id)

  const prompts = promptsReceived(booted.agentState).map((p) => p.text)
  expect(prompts).toHaveLength(2)
  for (const text of prompts) expect(text).toMatch(/\n\n# Worktree: .*\n\n## Notes\n- Use pnpm$/)
})

const structured = (prompt: string, extra: string[] = []) => [
  'format_version = 1', 'name = "Triage"',
  '[[steps]]', 'id = "judge"', 'name = "Judge"', `prompt = '${prompt}'`,
  `schema_json = '{"type":"object","properties":{"verdict":{"type":"string"}},"required":["verdict"]}'`,
  ...extra,
].join('\n')

test('an agent step with a schema outputs the value from Claude’s json block, which later steps read', async () => {
  const { agentState, write, start } = await boot()
  write('triage', structured('json {"verdict":"ship"}', ['[[steps]]', 'id = "next"', 'name = "Next"', 'prompt = "echo ${steps.judge.output}"', 'inputs = "template"']))

  const run = await settled(await start('repo:triage'))

  expect(run.status).toBe('done')
  expect(run.steps[0]).toMatchObject({ status: 'done', structured: { verdict: 'ship' } })
  expect(promptsReceived(agentState)[0]!.text).toContain('fenced `json` block')
  expect(run.steps[1]).toMatchObject({ status: 'done', result: '{"verdict":"ship"}' })
})

test('an agent step still without its json block after two reminders is malformed, and fails the run', async () => {
  const { agentState, write, start } = await boot()
  write('triage', structured('nojson'))

  const run = await settled(await start('repo:triage'))

  expect(run.status).toBe('failed')
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: 'Claude ended its turn without a fenced `json` block matching the schema.' })
  expect(promptsReceived(agentState)).toHaveLength(3)
})

test('a refusal fails the agent step', async () => {
  const { write, start } = await boot()
  write('triage', structured('refuse'))

  const run = await settled(await start('repo:triage'))

  expect(run.status).toBe('failed')
  expect(run.steps[0]).toMatchObject({ status: 'failed', error: "Claude declined this request. Rephrase the step's prompt." })
})
