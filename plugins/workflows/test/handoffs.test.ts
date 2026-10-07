import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { bootWithAgents, primaryWorktree } from '@gouda/plugin-agents/test/support.ts'
import type { Note } from '@gouda/plugin-notes/contract/notes.ts'
import { notesPlugin } from '@gouda/plugin-notes/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { WorkflowRunDetail } from '../src/contract.ts'
import { workflowsPlugin } from '../src/server/plugin.ts'

let svc: TestService | undefined
const homes: string[] = []
afterEach(async () => {
  await svc?.close()
  svc = undefined
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'gouda-home-'))
  homes.push(home)
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  const booted = await bootWithAgents({
    plugins: (agents) => {
      const notes = notesPlugin()
      const workflows = workflowsPlugin({ home, agents, notes })
      workflows.register('test:hold', {
        describe: { label: 'Hold', description: 'Waits until the test lets it go.', icon: 'pause', fields: [], output: { description: 'Nothing.' } },
        handler: async () => {
          await released
          return { status: 'done' }
        },
      })
      return [notes, workflows]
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
  const handoffs = async (runId: string) => {
    const res = await booted.svc.get(`/v1/worktrees/${worktree.id}/notes/workflow-handoffs-${runId}`)
    return res.status === 200 ? (res.body as Note) : null
  }
  return { worktree, write, start, handoffs, release }
}

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'safety-rail', 'completed-with-failures'])
const settled = (runId: string) =>
  waitFor(async () => {
    const run = (await svc!.get(`/v1/workflow-runs/${runId}`)).body as WorkflowRunDetail
    return TERMINAL.has(run.status) ? run : null
  })

test('each agent step adds its output to the run’s handoff note, which Claude stops being given once the run ends', async () => {
  const { worktree, write, start, handoffs, release } = await boot()
  write('ship', [
    'format_version = 1', 'name = "Ship it"',
    '[[steps]]', 'id = "plan"', 'name = "Plan"', 'prompt = "echo the plan is ready"',
    '[[steps]]', 'id = "build"', 'name = "Build"', 'prompt = "echo built it"',
    '[[steps]]', 'id = "hold"', 'name = "Hold"', 'kind = "test:hold"',
  ].join('\n'))
  const runId = await start('repo:ship')

  const during = await waitFor(async () => {
    const note = await handoffs(runId)
    return note?.body.includes('## Build') ? note : null
  })
  expect(during).toMatchObject({
    title: 'Workflow handoffs · Ship it', author: 'workflow', kind: 'handoff', originWorktreeId: worktree.id, included: true,
    body: '## Plan\nthe plan is ready\n\n## Build\nbuilt it\n',
  })

  release()

  expect((await settled(runId)).status).toBe('done')
  await waitFor(async () => (await handoffs(runId))?.included === false)
  expect((await handoffs(runId))!.body).toBe('## Plan\nthe plan is ready\n\n## Build\nbuilt it\n')
})

test('a run that fails still sets its handoff note aside, and a failed step adds nothing to it', async () => {
  const { write, start, handoffs } = await boot()
  write('broken', [
    'format_version = 1', 'name = "Broken"',
    '[[steps]]', 'id = "plan"', 'name = "Plan"', 'prompt = "echo planned"',
    '[[steps]]', 'id = "try"', 'name = "Try"', 'prompt = "fail"',
  ].join('\n'))
  const runId = await start('repo:broken')

  expect((await settled(runId)).status).toBe('failed')
  await waitFor(async () => (await handoffs(runId))?.included === false)
  expect((await handoffs(runId))!.body).toBe('## Plan\nplanned\n')
})

test('a step with a schema adds its value to the handoff note', async () => {
  const { write, start, handoffs } = await boot()
  write('judge', [
    'format_version = 1', 'name = "Judge"',
    '[[steps]]', 'id = "judge"', 'name = "Judge"', `prompt = 'json {"verdict":"ship"}'`,
    `schema_json = '{"type":"object","properties":{"verdict":{"type":"string"}},"required":["verdict"]}'`,
  ].join('\n'))
  const runId = await start('repo:judge')

  expect((await settled(runId)).status).toBe('done')
  await waitFor(async () => (await handoffs(runId))?.included === false)
  expect((await handoffs(runId))!.body).toBe('## Judge\n{\n  "verdict": "ship"\n}\n')
})

test('a run with no agent step leaves no handoff note', async () => {
  const { write, start, handoffs, release } = await boot()
  write('quiet', 'format_version = 1\nname = "Quiet"\n[[steps]]\nid = "hold"\nname = "Hold"\nkind = "test:hold"\n')
  release()

  const runId = await start('repo:quiet')

  expect((await settled(runId)).status).toBe('done')
  expect(await handoffs(runId)).toBeNull()
})
