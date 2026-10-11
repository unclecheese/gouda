import { expect, test } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { QuitConcerns } from '@gouda/protocol/quit.ts'
import { newSession, prompt, waitForState } from '@gouda/plugin-agents/test/support.ts'
import type { WorkflowTriggers } from '../src/contract.ts'
import { boot, flow, runIs, scripted } from './support.ts'

const nightly = `format_version = 1
name = "Nightly"

[[triggers]]
on = "schedule"
daily = "09:00"
timezone = "UTC"
${scripted('work', 'say = "done"')}`

test('quit concerns list working sessions, live runs and the schedules that are on in unpaused projects', async () => {
  const t = await boot({ agents: true })
  const concerns = async () => (await t.svc.get('/v1/quit-concerns')).body as QuitConcerns
  expect(await concerns()).toEqual({ sessions: [], runs: [], schedules: 0 })

  const session = await newSession(t.svc, t.worktree)
  await prompt(t.svc, session.id, 'wait')
  await waitForState(t.svc, session.id, 'running')
  const title = ((await t.svc.get('/v1/sessions')).body as Session[]).find((s) => s.id === session.id)!.title

  const runId = await t.start(t.write('hang', flow('Long haul', scripted('wait', 'hang = true'))))
  await t.until(runId, runIs('running'))

  t.write('nightly', nightly, t.home)
  const triggers = `/v1/worktrees/${t.worktree.id}/workflow-triggers`
  const schedule = ((await t.svc.get(triggers)).body as WorkflowTriggers).triggers.find((trigger) => trigger.workflowId === 'user:nightly')!
  await t.svc.post(triggers, { workflowId: 'user:nightly', triggerId: schedule.triggerId, enabled: true })

  expect(await concerns()).toEqual({ sessions: [title], runs: [{ id: runId, name: 'Long haul' }], schedules: 1 })

  await t.svc.post(`${triggers}/pause`, { paused: true })
  expect((await concerns()).schedules).toBe(0)

  await t.svc.post(`/v1/workflow-runs/${runId}/cancel`)
  await t.until(runId, runIs('cancelled'))
  expect((await concerns()).runs).toEqual([])
})
