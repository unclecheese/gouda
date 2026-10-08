import { describe, expect, it } from 'vitest'
import type { WorkflowDef, WorkflowTrigger } from '../../contract.ts'
import { validateWorkflow } from '../definition.ts'
import { builtinStepKinds, validationCatalog } from '../kinds.ts'
import { branchMatches, triggerInputs } from './definition.ts'

const check = (triggers: unknown[], inputs: WorkflowDef['inputs'] = [{ name: 'pr', required: true }, { name: 'note', default: 'none' }]) => validateWorkflow({
  formatVersion: 1, name: 'w', inputs, triggers: triggers as WorkflowTrigger[], steps: [{ id: 'gate', name: 'gate', kind: 'gate-human' }],
}, validationCatalog(builtinStepKinds()))

describe('a workflow’s triggers', () => {
  it('accept an event they know, branch patterns, and inputs filled from literals and the event', () => {
    expect(check([{ on: 'pr-opened', branches: ['main', 'feature/*'], with: { pr: { event: '/pr/number', as: 'text' }, note: { literal: 'hi' } } }])).toEqual([])
  })

  it('refuse an event they don’t know, and branches that aren’t patterns', () => {
    expect(check([{ on: 'someday', with: { pr: { literal: '1' } } }, { on: 'pr-opened', branches: 'main', with: { pr: { literal: '1' } } }])).toEqual([
      'trigger 1 on must be one of checks-failed, pr-opened, worktree-created',
      'trigger 2 branches must be a list of branch patterns',
    ])
  })

  it('refuse an input the workflow doesn’t declare, a binding that reads a step, and a required input left empty', () => {
    expect(check([{ on: 'pr-opened', with: { issue: { literal: 1 }, pr: { step: 'gate' } } }, { on: 'pr-opened' }])).toEqual([
      "trigger 1 with names undeclared input 'issue'",
      "trigger 1 with 'pr' can't read a step here",
      "trigger 2 doesn't fill required input 'pr'",
    ])
  })
})

describe('a trigger firing', () => {
  it('matches any branch without patterns, else one a glob matches', () => {
    expect(branchMatches({ on: 'pr-opened' }, 'anything')).toBe(true)
    expect(branchMatches({ on: 'pr-opened', branches: ['feature/*'] }, 'feature/login')).toBe(true)
    expect(branchMatches({ on: 'pr-opened', branches: ['feature/*'] }, 'feature/a/b')).toBe(false)
    expect(branchMatches({ on: 'pr-opened', branches: ['feature/**', 'main'] }, 'feature/a/b')).toBe(true)
    expect(branchMatches({ on: 'pr-opened', branches: ['main'] }, 'mainline')).toBe(false)
  })

  it('reads its inputs from the event, leaving out what isn’t there', () => {
    const trigger: WorkflowTrigger = { on: 'pr-opened', with: { pr: { event: '/pr/number', as: 'text' }, base: { event: '/pr/base' }, sha: { event: '/pr/sha' }, kind: { literal: 'review' } } }
    expect(triggerInputs(trigger, { pr: { number: 42, base: 'main' } })).toEqual({ pr: '42', base: 'main', kind: 'review' })
  })
})
