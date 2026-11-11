import { describe, expect, it } from 'vitest'
import type { WorkflowDef, WorkflowTrigger } from '../../contract.ts'
import { validateWorkflow } from '../definition.ts'
import { builtinStepKinds, validationCatalog } from '../kinds.ts'
import { branchMatches, pullMatches, triggerId, triggerInputs } from './definition.ts'

const check = (triggers: unknown[], inputs: WorkflowDef['inputs'] = [{ name: 'pr', required: true }, { name: 'note', default: 'none' }]) => validateWorkflow({
  formatVersion: 1, name: 'w', inputs, triggers: triggers as WorkflowTrigger[], steps: [{ id: 'gate', name: 'gate', kind: 'gate-human' }],
}, validationCatalog(builtinStepKinds()))

describe('a workflow’s triggers', () => {
  it('accept an event they know, branch patterns, and inputs filled from literals and the event', () => {
    expect(check([{ on: 'pr-opened', branches: ['main', 'feature/*'], with: { pr: { event: '/pr/number', as: 'text' }, note: { literal: 'hi' } } }])).toEqual([])
  })

  it('refuse an event they don’t know, and branches that aren’t patterns', () => {
    expect(check([{ on: 'someday', with: { pr: { literal: '1' } } }, { on: 'pr-opened', branches: 'main', with: { pr: { literal: '1' } } }])).toEqual([
      'trigger 1 on must be one of checks-failed, pr-conflicted, pr-opened, pr-merged, pr-closed, review-requested, review-opened, worktree-created, schedule',
      'trigger 2 branches must be a list of branch patterns',
    ])
  })

  it('accept a schedule with one cadence, in a zone or the system’s, filling inputs from its slot', () => {
    expect(check([
      { on: 'schedule', every: '30m', with: { pr: { event: '/schedule/dueAt' } } },
      { on: 'schedule', daily: '09:00', timezone: 'Pacific/Auckland', with: { pr: { literal: '1' } } },
      { on: 'schedule', weekly: 'mon 09:00', with: { pr: { literal: '1' } } },
    ])).toEqual([])
  })

  it('refuse a schedule without one cadence that reads, in a zone Gouda doesn’t know, or on branches', () => {
    const fill = { pr: { literal: '1' } }
    expect(check([
      { on: 'schedule', with: fill },
      { on: 'schedule', every: '30m', daily: '09:00', with: fill },
      { on: 'schedule', every: '5m', with: fill },
      { on: 'schedule', every: 30, with: fill },
      { on: 'schedule', daily: '9am', with: fill },
      { on: 'schedule', weekly: 'monday 09:00', with: fill },
      { on: 'schedule', daily: '09:00', timezone: 'Mars/Olympus', with: fill },
      { on: 'schedule', daily: '10:00', timezone: 5, with: fill },
      { on: 'schedule', daily: '11:00', branches: ['main'], with: fill },
      { on: 'pr-opened', daily: '09:00', timezone: 'UTC', with: fill },
    ])).toEqual([
      'trigger 1 needs one of every, daily or weekly',
      'trigger 2 has more than one of every, daily and weekly: keep one',
      'trigger 3 every must be a duration such as "30m" or "2h", from 15 minutes to 7 days',
      'trigger 4 every must be a duration such as "30m" or "2h", from 15 minutes to 7 days',
      'trigger 5 daily must be a time such as "09:00"',
      'trigger 6 weekly must be a day and time such as "mon 09:00"',
      'trigger 7 timezone must be an IANA name such as "Europe/London"',
      'trigger 8 timezone must be an IANA name such as "Europe/London"',
      'trigger 9 branches can’t be set on a schedule, which runs in a new worktree off the default branch',
      'trigger 10 daily is for schedules only',
      'trigger 10 timezone is for schedules only',
    ])
  })

  it('accept pull request filters on a pull request’s events, and refuse them elsewhere or malformed', () => {
    const fill = { pr: { literal: '1' } }
    expect(check([
      { on: 'pr-opened', authors: ['octocat'], draft: false, labels: ['needs-review'], with: fill },
      { on: 'checks-failed', labels: ['ci'], with: fill },
    ])).toEqual([])
    expect(check([
      { on: 'worktree-created', authors: ['octocat'], draft: true, with: fill },
      { on: 'pr-opened', authors: 'octocat', labels: [''], draft: 'no', with: fill },
    ])).toEqual([
      'trigger 1 authors is for pull request triggers only',
      'trigger 1 draft is for pull request triggers only',
      'trigger 2 authors must be a list of GitHub logins',
      'trigger 2 labels must be a list of label names',
      'trigger 2 draft must be true or false',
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

describe('a trigger’s name', () => {
  it('is made from its cadence and zone as well as its event, branches and bindings', () => {
    expect(triggerId({ on: 'pr-opened', branches: ['main'], with: { pr: { event: '/pr/number' } } })).toBe('~3fbe972d6ebe')
    const names = [
      { on: 'schedule', daily: '09:00' },
      { on: 'schedule', daily: '10:00' },
      { on: 'schedule', weekly: 'mon 09:00' },
      { on: 'schedule', daily: '09:00', timezone: 'UTC' },
      { on: 'schedule', every: '1h' },
    ].map((trigger) => triggerId(trigger as WorkflowTrigger))
    expect(new Set(names).size).toBe(names.length)
    expect(triggerId({ on: 'schedule', daily: '09:00', timezone: 'UTC' })).toBe(names[3])
  })

  it('is made from its pull request filters too, when it has them', () => {
    const plain: WorkflowTrigger = { on: 'pr-opened' }
    const names = [plain, { ...plain, authors: ['octocat'] }, { ...plain, draft: false }, { ...plain, draft: true }, { ...plain, labels: ['ci'] }].map(triggerId)
    expect(new Set(names).size).toBe(names.length)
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

  it('lets through a pull request by one of its authors, draft or not as it asks, with one of its labels, whatever their case', () => {
    const pr = (extra: Record<string, unknown>) => ({ pr: { number: 1, author: 'Hubot', draft: false, labels: ['Needs-Review'], ...extra } })
    expect(pullMatches({ on: 'pr-opened' }, pr({}))).toBe(true)
    expect(pullMatches({ on: 'pr-opened', authors: ['hubot', 'octocat'] }, pr({}))).toBe(true)
    expect(pullMatches({ on: 'pr-opened', authors: ['octocat'] }, pr({}))).toBe(false)
    expect(pullMatches({ on: 'pr-opened', authors: ['octocat'] }, pr({ author: null }))).toBe(false)
    expect(pullMatches({ on: 'pr-opened', draft: false }, pr({}))).toBe(true)
    expect(pullMatches({ on: 'pr-opened', draft: true }, pr({}))).toBe(false)
    expect(pullMatches({ on: 'pr-opened', draft: true }, pr({ draft: true }))).toBe(true)
    expect(pullMatches({ on: 'pr-opened', labels: ['urgent', 'needs-review'] }, pr({}))).toBe(true)
    expect(pullMatches({ on: 'pr-opened', labels: ['urgent'] }, pr({}))).toBe(false)
    expect(pullMatches({ on: 'pr-opened', labels: ['urgent'] }, pr({ labels: undefined }))).toBe(false)
  })

  it('reads its inputs from the event, leaving out what isn’t there', () => {
    const trigger: WorkflowTrigger = { on: 'pr-opened', with: { pr: { event: '/pr/number', as: 'text' }, base: { event: '/pr/base' }, sha: { event: '/pr/sha' }, kind: { literal: 'review' } } }
    expect(triggerInputs(trigger, { pr: { number: 42, base: 'main' } })).toEqual({ pr: '42', base: 'main', kind: 'review' })
  })
})
