import { expect, test } from 'vitest'
import type { WorkflowDef, WorkflowStepDef } from './contract.ts'
import { mergeWorkflow } from './merge.ts'
import { workflowEdges } from './workflow-edges.ts'

const step = (id: string, extra: Partial<WorkflowStepDef> = {}): WorkflowStepDef => ({ id, name: id, kind: 'agent', ...extra })
const def = (steps: WorkflowStepDef[], extra: Partial<WorkflowDef> = {}): WorkflowDef => ({ formatVersion: 1, name: 'Review', steps, ...extra })
const ids = (workflow: WorkflowDef) => workflow.steps.map((s) => s.id)

const base = def([step('read', { prompt: 'Read it' }), step('fix', { prompt: 'Fix it' }), step('ship', { prompt: 'Ship it' })])

test('a step changed on one side takes that side’s change', () => {
  const mine = def([step('read', { prompt: 'Read it twice' }), step('fix', { prompt: 'Fix it' }), step('ship', { prompt: 'Ship it' })])
  const theirs = def([step('read', { prompt: 'Read it' }), step('fix', { prompt: 'Fix it' }), step('ship', { prompt: 'Ship it now' })])
  expect(mergeWorkflow(base, mine, theirs).steps.map((s) => s.prompt)).toEqual(['Read it twice', 'Fix it', 'Ship it now'])
})

test('a step changed on both sides keeps mine whole', () => {
  const mine = def([step('read', { prompt: 'Read it twice' }), step('fix', { prompt: 'Fix it' }), step('ship', { prompt: 'Ship it' })])
  const theirs = def([step('read', { prompt: 'Skim it', timeoutMs: 1000 }), step('fix', { prompt: 'Fix it' }), step('ship', { prompt: 'Ship it' })])
  expect(mergeWorkflow(base, mine, theirs).steps[0]).toEqual(step('read', { prompt: 'Read it twice' }))
})

test('steps added on either side are both kept, each after the step it followed', () => {
  const mine = def([step('read', { prompt: 'Read it' }), step('test'), step('fix', { prompt: 'Fix it' }), step('ship', { prompt: 'Ship it' })])
  const theirs = def([step('lint'), step('read', { prompt: 'Read it' }), step('fix', { prompt: 'Fix it' }), step('ship', { prompt: 'Ship it' }), step('announce')])
  expect(ids(mergeWorkflow(base, mine, theirs))).toEqual(['lint', 'read', 'test', 'fix', 'ship', 'announce'])
})

test('a step both sides added under the same id keeps mine', () => {
  const mine = def([...base.steps, step('announce', { prompt: 'Mine' })])
  const theirs = def([...base.steps, step('announce', { prompt: 'Theirs' })])
  expect(mergeWorkflow(base, mine, theirs).steps.at(-1)).toEqual(step('announce', { prompt: 'Mine' }))
})

test('a step removed on one side stays removed, unless it’s mine that changed what they removed', () => {
  const removed = def([base.steps[0]!, base.steps[2]!])
  expect(ids(mergeWorkflow(base, removed, base))).toEqual(['read', 'ship'])
  expect(ids(mergeWorkflow(base, base, removed))).toEqual(['read', 'ship'])

  const editedFix = def([base.steps[0]!, step('fix', { prompt: 'Fix it properly' }), base.steps[2]!])
  expect(ids(mergeWorkflow(base, removed, editedFix))).toEqual(['read', 'ship'])
  expect(ids(mergeWorkflow(base, editedFix, removed))).toEqual(ids(editedFix))
  expect(mergeWorkflow(base, editedFix, removed).steps[1]).toEqual(editedFix.steps[1])

  const shipFirstWithoutFix = def([base.steps[2]!, base.steps[0]!])
  expect(ids(mergeWorkflow(base, editedFix, shipFirstWithoutFix))).toEqual(['ship', 'read', 'fix'])
})

test('a reorder on one side is kept, and on both sides mine’s order wins', () => {
  const reordered = def([base.steps[1]!, base.steps[0]!, base.steps[2]!])
  const withExtra = def([...base.steps, step('announce')])
  expect(ids(mergeWorkflow(base, base, reordered))).toEqual(['fix', 'read', 'ship'])
  expect(ids(mergeWorkflow(base, reordered, withExtra))).toEqual(['fix', 'read', 'ship', 'announce'])
  expect(ids(mergeWorkflow(base, withExtra, reordered))).toEqual(['fix', 'read', 'ship', 'announce'])

  const shipFirst = def([base.steps[2]!, base.steps[0]!, base.steps[1]!])
  expect(ids(mergeWorkflow(base, reordered, shipFirst))).toEqual(['fix', 'read', 'ship'])
})

test('the workflow’s own settings merge field by field, mine winning a field changed on both sides', () => {
  const settled = def(base.steps, { posture: 'gated', maxConcurrency: 2, inputs: [{ name: 'topic' }] })
  const mine = def(base.steps, { name: 'Review mine', posture: 'autonomous', maxConcurrency: 2, inputs: [{ name: 'topic' }] })
  const theirs = def(base.steps, { posture: 'gated', maxConcurrency: 4, inputs: [{ name: 'topic', required: true }], maxWallTimeMs: 60_000 })
  const merged = mergeWorkflow(settled, mine, theirs)
  expect(merged).toMatchObject({ name: 'Review mine', posture: 'autonomous', maxConcurrency: 4, inputs: [{ name: 'topic', required: true }], maxWallTimeMs: 60_000 })

  const dropped = def(base.steps, { posture: 'gated', inputs: [{ name: 'topic' }] })
  expect(mergeWorkflow(settled, dropped, settled)).not.toHaveProperty('maxConcurrency')
  expect(mergeWorkflow(settled, def(base.steps, { posture: 'gated', maxConcurrency: 3, inputs: [{ name: 'topic' }] }), dropped).maxConcurrency).toBe(3)
})

test('with nothing changed on my side the result is theirs, and with nothing changed on theirs it is mine', () => {
  const theirs = def([step('read'), step('announce')], { posture: 'autonomous' })
  expect(mergeWorkflow(base, base, theirs)).toEqual(theirs)
  expect(mergeWorkflow(base, theirs, base)).toEqual(theirs)
})

test('steps both sides add after the same step each keep waiting on it, not on each other', () => {
  const settled = def([step('a'), step('b')])
  const mine = def([step('a'), step('b'), step('c')])
  const theirs = def([step('a'), step('b'), step('d')])
  const edges = workflowEdges(mergeWorkflow(settled, mine, theirs).steps)
  expect(edges.get('c')).toEqual(['b'])
  expect(edges.get('d')).toEqual(['b'])
})

test('a step keeps what it waited on wherever the merge puts it, and an explicit after stays written out', () => {
  const settled = def([step('a'), step('b', { after: ['a'] }), step('c')])
  const theirs = def([step('lint'), step('a'), step('b', { after: ['a'] }), step('c')])
  const mine = def([step('a'), step('b', { after: ['a'] }), step('c', { prompt: 'Mine' })])
  const merged = mergeWorkflow(settled, mine, theirs)
  expect(merged.steps.map((s) => [s.id, s.after])).toEqual([['lint', undefined], ['a', undefined], ['b', ['a']], ['c', undefined]])
})
