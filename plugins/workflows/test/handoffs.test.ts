import { expect, test } from 'vitest'
import type { Note } from '@gouda/plugin-notes/contract/notes.ts'
import { notesPlugin } from '@gouda/plugin-notes/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { boot as bootService } from './support.ts'

async function boot() {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  const notes = notesPlugin()
  const booted = await bootService({
    agents: true,
    options: { notes },
    plugins: (workflows) => {
      workflows.register('test:hold', {
        describe: { label: 'Hold', description: 'Waits until the test lets it go.', icon: 'pause', fields: [], output: { description: 'Nothing.' } },
        handler: async () => {
          await released
          return { status: 'done' }
        },
      })
      return [notes]
    },
  })
  const handoffs = async (runId: string) => {
    const res = await booted.svc.get(`/v1/worktrees/${booted.worktree.id}/notes/workflow-handoffs-${runId}`)
    return res.status === 200 ? (res.body as Note) : null
  }
  return { ...booted, handoffs, release }
}

test('each agent step adds its output to the run’s handoff note, which Claude stops being given once the run ends', async () => {
  const { worktree, write, start, handoffs, release, settled } = await boot()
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
  const { write, start, handoffs, settled } = await boot()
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
  const { write, start, handoffs, settled } = await boot()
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
  const { write, start, handoffs, release, settled } = await boot()
  write('quiet', 'format_version = 1\nname = "Quiet"\n[[steps]]\nid = "hold"\nname = "Hold"\nkind = "test:hold"\n')
  release()

  const runId = await start('repo:quiet')

  expect((await settled(runId)).status).toBe('done')
  expect(await handoffs(runId)).toBeNull()
})

test('a retry that puts the run back to running gives Claude its handoff note again', async () => {
  const { svc, write, start, settled, handoffs, release } = await boot()
  write('broken', [
    'format_version = 1', 'name = "Broken"',
    '[[steps]]', 'id = "plan"', 'name = "Plan"', 'prompt = "echo planned"',
    '[[steps]]', 'id = "try"', 'name = "Try"', 'prompt = "fail"',
    '[[steps]]', 'id = "hold"', 'name = "Hold"', 'kind = "test:hold"',
  ].join('\n'))
  const runId = await start('repo:broken')
  expect((await settled(runId)).status).toBe('failed')
  await waitFor(async () => (await handoffs(runId))?.included === false)

  expect((await svc.post(`/v1/workflow-runs/${runId}/retry`, { stepId: 'try', prompt: 'echo fixed' })).status).toBe(200)

  const during = await waitFor(async () => {
    const note = await handoffs(runId)
    return note?.body.includes('## Try') ? note : null
  })
  expect(during).toMatchObject({ included: true, body: '## Plan\nplanned\n\n## Try\nfixed\n' })
  release()
  expect((await settled(runId)).status).toBe('done')
  await waitFor(async () => (await handoffs(runId))?.included === false)
})
