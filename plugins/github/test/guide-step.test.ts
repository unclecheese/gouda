import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Usage } from '@gouda/protocol/domain.ts'
import type { JsonValue, StepHandlerContext, StepHandlerOutcome, WorkflowStep } from '@gouda/plugin-workflows/contract.ts'
import { stepOutput } from '@gouda/plugin-workflows/server/steps/prepare.ts'
import { renderTemplate } from '@gouda/plugin-workflows/server/templates.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'
import { waitFor } from '@gouda/server/test/helpers.ts'
import { GUIDE_KIND, guideStep } from '../src/server/guide/step.ts'
import { closeGuides, setupGuides, USAGE } from './guide-support.ts'

afterEach(closeGuides)

/** A step's context in run `run-1`, its budgets answering as `budget` says, and what the step did with them. */
function stepContext(config: Record<string, unknown> = {}, budget: { admitted?: boolean; over?: string } = {}) {
  const controller = new AbortController()
  const spent: Usage[] = []
  const amended: Array<Partial<Usage>> = []
  let released = 0
  let asked = 0
  const ctx = {
    run: { id: 'run-1', name: 'Review #7' },
    step: { stepId: 'guide' },
    def: { id: 'guide', name: 'guide', kind: GUIDE_KIND, with: config },
    worktreeId: 'wt',
    signal: controller.signal,
    renderedPrompt: '',
    inputs: {},
    upstream: [],
    values: {},
    emit: () => undefined,
    checkpoint: () => undefined,
    needsYou: () => asked++,
    reserveTurn: () =>
      budget.admitted === false
        ? { admitted: false, error: 'The run has spent its budget.' }
        : { admitted: true, settle: (usage: Usage) => (spent.push(usage), budget.over ?? null), release: () => released++, amend: (usage: Partial<Usage>) => amended.push(usage) },
  } as unknown as StepHandlerContext
  return { ctx, cancel: () => controller.abort(), spent, amended, released: () => released, asked: () => asked }
}

const runStep = (guides: Parameters<typeof guideStep>[0], ctx: StepHandlerContext): Promise<StepHandlerOutcome> => guideStep(guides).handler(ctx)

test("the step writes the worktree's guide in a session of the run's, under its budgets, and hands on its summary and counts", async () => {
  const t = await setupGuides({ asks: true })
  const step = stepContext({ focus: 'The greeting.', background: 'The plan said to greet people.' })

  const outcome = await runStep(() => t.guides, step.ctx)

  expect(outcome).toEqual({
    status: 'done',
    result: 'Adds a greeting.\n\n- The greeting',
    structured: { summary: 'Adds a greeting.', outline: 'Adds a greeting.\n\n- The greeting', steps: ['The greeting'], risks: 1, lookClosely: 0, explains: 0, uncovered: 2 },
    sessionId: 's1',
  })
  const [request] = t.asked
  expect(request).toMatchObject({ origin: { kind: 'workflow', runId: 'run-1', stepId: 'guide' }, title: 'guide · Review #7', readOnly: true })
  expect(request!.prompt).toContain('The greeting.')
  expect(request!.context).toContainEqual({ label: 'Background from the workflow', content: 'The plan said to greet people.' })
  expect(step.spent).toEqual([USAGE])
  expect(step.amended).toEqual([{ costUsd: 0.01 }])
  expect(step.asked()).toBe(1)
  expect(t.closed).toEqual([])
  expect((await t.guides.view('wt')).guide?.status).toBe('ready')
})

test('a guide already written for the same commits is kept and costs nothing, and one written before a new commit is written again', async () => {
  const t = await setupGuides()
  await t.guides.generate('wt')
  await t.settled()

  const step = stepContext()
  expect(await runStep(() => t.guides, step.ctx)).toMatchObject({ status: 'done', sessionId: 's1' })
  expect(t.asked).toHaveLength(1)
  expect(step.spent).toEqual([])
  expect(step.released()).toBe(1)

  t.commit()
  expect(await runStep(() => t.guides, stepContext().ctx)).toMatchObject({ status: 'done' })
  expect(t.asked).toHaveLength(2)
})

test("a guide someone is already writing is waited on, and cancelling the run leaves it to them", async () => {
  const t = await setupGuides()
  t.hold()
  await t.guides.generate('wt')
  const step = stepContext()

  const outcome = runStep(() => t.guides, step.ctx)
  await new Promise((resolve) => setTimeout(resolve, 20))
  step.cancel()

  expect(await outcome).toEqual({ status: 'cancelled', error: 'Step cancelled.' })
  expect((await t.guides.view('wt')).guide?.status).toBe('generating')
  expect(step.released()).toBe(1)
  t.release()
  expect((await t.settled()).guide?.status).toBe('ready')
  expect(t.asked).toHaveLength(1)
})

test('cancelling the run stops the guide its step started, and still counts what the turn spent', async () => {
  const t = await setupGuides()
  t.hold()
  const step = stepContext()

  const outcome = runStep(() => t.guides, step.ctx)
  await waitFor(async () => t.asked.length === 1)
  step.cancel()

  expect(await outcome).toEqual({ status: 'cancelled', error: 'Step cancelled.' })
  expect(step.spent).toEqual([USAGE])
  expect((await t.guides.view('wt')).guide).toMatchObject({ status: 'failed', error: 'Stopped before the guide was ready.' })
})

test('a run cancelled before the turn starts stops it straight away', async () => {
  const t = await setupGuides()
  t.hold()
  const step = stepContext()
  step.cancel()

  expect(await runStep(() => t.guides, step.ctx)).toEqual({ status: 'cancelled', error: 'Step cancelled.' })
  expect((await t.guides.view('wt')).guide?.status).toBe('failed')
})

test('the budgets can refuse the turn or stop the step after it, and a guide that fails or has no pull request fails the step', async () => {
  const t = await setupGuides()
  expect(await runStep(() => t.guides, stepContext({}, { admitted: false }).ctx)).toEqual({ status: 'safety-rail', error: 'The run has spent its budget.' })
  expect(t.asked).toHaveLength(0)

  expect(await runStep(() => t.guides, stepContext({}, { over: 'The run went over $1.' }).ctx)).toEqual({ status: 'safety-rail', error: 'The run went over $1.', sessionId: 's1' })

  t.setPull(null)
  const step = stepContext()
  expect(await runStep(() => t.guides, step.ctx)).toEqual({ status: 'failed', error: 'This worktree has no pull request to guide.' })
  expect(step.released()).toBe(1)
  expect(await runStep(() => null, stepContext().ctx)).toEqual({ status: 'failed', error: 'The github plugin has not started.' })
})

test("a failed turn fails the step with Claude's error", async () => {
  const t = await setupGuides({ answer: () => ({ status: 'malformed', structured: null, error: 'No JSON.' }) })

  expect(await runStep(() => t.guides, stepContext().ctx)).toEqual({ status: 'failed', error: 'No JSON.', sessionId: 's1' })
})

test('workflows take the step kind, and refuse a written focus longer than a guide reads', () => {
  const workflows = workflowsPlugin({ home: mkdtempSync(join(tmpdir(), 'gouda-home-')) })
  const contribution = guideStep(() => null)

  expect(() => workflows.register(GUIDE_KIND, contribution)).not.toThrow()
  const validate = (focus: string) => contribution.validate!({ id: 'g', name: 'g', kind: GUIDE_KIND, with: { focus } } as never, { label: "Step 'g'" } as never)
  expect(validate('x'.repeat(2_001))).toEqual(["Step 'g' has a focus over 2,000 characters. Put longer context in its background."])
  expect(validate('${steps.plan.output}')).toEqual([])
})

test("a later step reads the outline as text and the counts as fields, as the runner renders the step's output", async () => {
  const t = await setupGuides()
  const outcome = await runStep(() => t.guides, stepContext().ctx)
  if (outcome.status !== 'done') throw new Error(outcome.status)
  const row = { result: outcome.result, structured: outcome.structured } as Pick<WorkflowStep, 'result' | 'structured'>
  const steps = [{ stepId: 'guide', status: 'done' as const, output: stepOutput(row), structured: outcome.structured as JsonValue }]

  expect(renderTemplate('${steps.guide.output.outline}', steps)).toBe('Adds a greeting.\n\n- The greeting')
  expect(renderTemplate('${steps.guide.output.risks}', steps)).toBe('1')
  expect(JSON.parse(renderTemplate('${steps.guide.output}', steps))).toMatchObject({ summary: 'Adds a greeting.' })
})
