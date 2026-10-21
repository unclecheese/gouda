import { describe, expect, it } from 'vitest'
import type { WorkflowDef, WorkflowStepDef } from '../../contract.ts'
import { workflowEdges } from '../../workflow-edges.ts'
import { BUILTIN_STEP_DESCRIPTIONS } from '../../step-fields.ts'
import {
  addStep,
  bindableSteps,
  branchTargets,
  moveStep,
  references,
  removeStep,
  renameInput,
  renameStep,
  setStepField,
  setWaitsOn,
  stepIdProblem,
  uniqueStepId,
  updateStep,
  waitCandidates,
} from './edits.ts'

const step = (id: string, extra: Partial<WorkflowStepDef> = {}): WorkflowStepDef => ({ id, name: id, kind: 'agent', ...extra })
const workflow = (...steps: WorkflowStepDef[]): WorkflowDef => ({ formatVersion: 1, name: 'Flow', steps })
const edges = (def: WorkflowDef) => Object.fromEntries(workflowEdges(def.steps))
const ids = (def: WorkflowDef) => def.steps.map((each) => each.id)

describe('adding a step', () => {
  it('goes straight after the selection, waiting on it alone, and moves nothing else', () => {
    const def = workflow(step('a'), step('b'), step('c'))
    const added = addStep(def, 'agent', 'Ask an agent', 'a')
    expect(added.id).toBe('agent')
    expect(ids(added.def)).toEqual(['a', 'agent', 'b', 'c'])
    expect(edges(added.def)).toEqual({ a: [], agent: ['a'], b: ['a'], c: ['b'] })
    expect(added.def.steps[2]!.after).toEqual(['a'])
    expect(added.def.steps[3]!.after).toBeUndefined()
  })

  it('goes at the end as a root with nothing selected, named for its kind without the plugin', () => {
    const added = addStep(workflow(step('a'), step('command')), 'terminal:command', 'Run a command')
    expect(added.id).toBe('command-2')
    expect(added.def.steps.at(-1)).toEqual({ id: 'command-2', name: 'Run a command', kind: 'terminal:command', after: [] })
  })
})

describe('removing a step', () => {
  it('never joins its neighbours up: what waited on it alone becomes a root', () => {
    const removed = removeStep(workflow(step('a'), step('b'), step('c')), 'b')
    expect(ids(removed)).toEqual(['a', 'c'])
    expect(edges(removed)).toEqual({ a: [], c: [] })
  })

  it('drops it from every list that names it and leaves the rest of each', () => {
    const removed = removeStep(workflow(step('a'), step('b', { after: [] }), step('c', { after: ['a', 'b'] }), step('d')), 'b')
    expect(edges(removed)).toEqual({ a: [], c: ['a'], d: ['c'] })
    expect(removed.steps.find((each) => each.id === 'd')!.after).toBeUndefined()
  })
})

describe('moving a step', () => {
  it('changes the order and nothing it or anything else waits on', () => {
    const def = workflow(step('a'), step('b'), step('c'))
    const moved = moveStep(def, 'c', -1)
    expect(ids(moved)).toEqual(['a', 'c', 'b'])
    expect(edges(moved)).toEqual(edges(def))
    expect(moveStep(def, 'a', -1)).toBe(def)
    expect(moveStep(def, 'c', 1)).toBe(def)
  })
})

describe('waits on', () => {
  it('offers only steps that wouldn’t close a loop or that it doesn’t already wait on', () => {
    const def = workflow(step('a'), step('b'), step('c'), step('d', { after: ['a'] }))
    expect(waitCandidates(def, 'b')).toEqual(['d'])
    expect(waitCandidates(def, 'a')).toEqual([])
    expect(waitCandidates(def, 'd')).toEqual(['b', 'c'])
    expect(edges(setWaitsOn(def, 'c', ['a', 'd']))).toMatchObject({ c: ['a', 'd'], d: ['a'] })
  })
})

describe('renaming a step', () => {
  it('carries what waits on it, branches to it and reads it along', () => {
    const def: WorkflowDef = {
      ...workflow(
        step('plan', { schema: { type: 'object' } }),
        step('pick', { kind: 'decide', prompt: 'Given ${steps.plan.output}', branches: { yes: 'plan', no: 'done' } }),
        step('loop', { kind: 'for-each', workflow: 'fix', items: { step: 'plan', pointer: '/items' }, titleWith: { what: { step: 'plan', pointer: '/name' } } }),
        step('check', { kind: 'if', condition: { all: [{ left: { step: 'plan', pointer: '/ok' }, op: 'eq', right: { literal: true } }] } }),
        step('cmd', { kind: 'terminal:command', after: ['plan'], with: { command: 'echo ${steps.plan.output} ${steps.planner.output} ${steps.plan.output.items.0}', step: 'plan' } }),
        step('done'),
      ),
      outputs: [{ name: 'plan', schema: {}, from: { step: 'plan' } }],
    }
    const renamed = renameStep(def, 'plan', 'outline')
    expect(ids(renamed)[0]).toBe('outline')
    expect(renamed.steps[1]).toMatchObject({ prompt: 'Given ${steps.outline.output}', branches: { yes: 'outline', no: 'done' } })
    expect(renamed.steps[2]).toMatchObject({ items: { step: 'outline', pointer: '/items' }, titleWith: { what: { step: 'outline', pointer: '/name' } } })
    expect(renamed.steps[3]!.condition).toEqual({ all: [{ left: { step: 'outline', pointer: '/ok' }, op: 'eq', right: { literal: true } }] })
    expect(renamed.steps[4]).toMatchObject({ after: ['outline'], with: { command: 'echo ${steps.outline.output} ${steps.planner.output} ${steps.outline.output.items.0}', step: 'plan' } })
    expect(renamed.outputs).toEqual([{ name: 'plan', schema: {}, from: { step: 'outline' } }])
    expect(edges(renamed)).toMatchObject({ pick: ['outline'], cmd: ['outline'] })
  })

  it('refuses an id that’s taken or malformed', () => {
    const def = workflow(step('a'), step('b'))
    expect(renameStep(def, 'a', 'b')).toBe(def)
    expect(renameStep(def, 'a', 'has space')).toBe(def)
    expect(stepIdProblem(def, 'a', 'b')).toBe('Another step’s id is b.')
    expect(stepIdProblem(def, 'a', 'a')).toBeNull()
    expect(uniqueStepId(def, 'Ask Claude!')).toBe('ask-claude')
  })
})

it('renaming an input carries every prompt, binding and trigger that reads it along', () => {
  const def: WorkflowDef = {
    ...workflow(step('a', { prompt: 'Fix ${inputs.issue} not ${inputs.issues}' }), step('b', { kind: 'workflow', workflow: 'child', with: { what: { input: 'issue' } } })),
    inputs: [{ name: 'issue' }, { name: 'issues' }],
    triggers: [{ on: 'pr-opened', with: { issue: { event: '/pr/title' } } }],
  }
  const renamed = renameInput(def, 'issue', 'ticket')
  expect(renamed.inputs).toEqual([{ name: 'ticket' }, { name: 'issues' }])
  expect(renamed.steps[0]!.prompt).toBe('Fix ${inputs.ticket} not ${inputs.issues}')
  expect(renamed.steps[1]!.with).toEqual({ what: { input: 'ticket' } })
  expect(renamed.triggers).toEqual([{ on: 'pr-opened', with: { ticket: { event: '/pr/title' } } }])
  expect(renameInput(def, 'issue', 'issues')).toBe(def)
})

it('a field lands on the step for a built-in kind and in `with` for a contributed one, and empty removes it', () => {
  const def = workflow(step('a'), step('cmd', { kind: 'terminal:command' }))
  const set = setStepField(setStepField(def, 'a', 'prompt', 'Go'), 'cmd', 'command', 'pnpm test')
  expect(set.steps[0]!.prompt).toBe('Go')
  expect(set.steps[1]!.with).toEqual({ command: 'pnpm test' })
  const cleared = setStepField(setStepField(set, 'cmd', 'command', ''), 'a', 'prompt', '')
  expect(cleared.steps).toEqual(def.steps)
  expect(updateStep(def, 'a', { timeoutMs: 60_000 }).steps[0]!.timeoutMs).toBe(60_000)
})

it('references are the declared inputs and every step that runs before, in order', () => {
  const def: WorkflowDef = {
    ...workflow(step('a'), step('b', { after: [] }), step('c', { after: ['a'] }), step('d')),
    inputs: [{ name: 'issue' }, { name: 'bad name' }],
  }
  expect(references(def, 'd')).toEqual(['${inputs.issue}', '${steps.a.output}', '${steps.c.output}'])
  expect(references(def, 'a')).toEqual(['${inputs.issue}'])
})

it('references offer each field a step’s result schema, or its kind’s, names', () => {
  const def = workflow(
    step('count', { schema: { type: 'object', properties: { commit_count: { type: 'integer' }, 'a.b': { type: 'string' } } } }),
    step('pick', { kind: 'decide' }),
    step('tell'),
  )
  expect(references(def, 'tell', (kind) => BUILTIN_STEP_DESCRIPTIONS[kind])).toEqual(['${steps.count.output}', '${steps.count.output.commit_count}', '${steps.pick.output}', '${steps.pick.output.verdict}', '${steps.pick.output.reason}'])
})

describe('what a step may branch to and read', () => {
  it('branches only to steps that wait on it, directly or through others', () => {
    const def = workflow(step('a'), step('decide', { kind: 'decide' }), step('b'), step('c', { after: ['b'] }), step('d', { after: ['a'] }))
    expect(branchTargets(def, 'decide')).toEqual(['b', 'c'])
    expect(branchTargets(def, 'd')).toEqual([])
  })

  it('reads only steps with structured output, and from a step only those it waits on', () => {
    const describe = (kind: string) => BUILTIN_STEP_DESCRIPTIONS[kind]
    const def = workflow(
      step('plain'),
      step('shaped', { schema: { type: 'object' } }),
      step('apart', { isolation: 'worktree' }),
      step('verdict', { kind: 'decide' }),
      step('reader', { kind: 'if' }),
      step('beside', { kind: 'decide', after: [] }),
    )
    expect(bindableSteps(def, describe, 'reader')).toEqual(['shaped', 'apart', 'verdict'])
    expect(bindableSteps(def, describe)).toEqual(['shaped', 'apart', 'verdict', 'reader', 'beside'])
  })
})
