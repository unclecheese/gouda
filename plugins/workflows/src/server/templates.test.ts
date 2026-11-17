import { describe, expect, it } from 'vitest'
import { renderTemplate, renderWith, type RunPlace, type TemplateStep } from './templates.ts'

const steps: TemplateStep[] = [
  { stepId: 'plan', status: 'done', output: 'Fix the parser' },
  { stepId: 'route', status: 'skipped', output: '' },
]

describe('rendering a template', () => {
  it('reads the run’s worktree and its pull request, and fails a step that reads a pull request there isn’t', () => {
    const place: RunPlace = { path: '/work/feature', branch: 'feature/x', pr: 7 }
    expect(renderTemplate('cd ${worktree.path} on ${worktree.branch} for #${pr.number}', steps, {}, place)).toBe('cd /work/feature on feature/x for #7')
    expect(renderWith({ command: 'gh pr view ${pr.number}' }, [], {}, place)).toEqual({ command: 'gh pr view 7' })
    expect(() => renderTemplate('gh pr view ${pr.number}', steps, {}, { ...place, pr: null })).toThrow("'${pr.number}' reads the pull request’s number, and the worktree has none")
    expect(() => renderTemplate('${worktree.path}', steps)).toThrow('reads the run’s worktree')
    expect(renderTemplate('${steps.plan.output} said ${inputs.x}', [{ stepId: 'plan', status: 'done', output: '${worktree.path}' }], { x: '${pr.number}' }, { ...place, pr: null })).toBe('${worktree.path} said ${pr.number}')
  })

  it('substitutes step outputs and inputs, with anything but a string as JSON', () => {
    expect(renderTemplate('Do ${steps.plan.output} on ${inputs.branch}, ${inputs.tries} tries, dry ${inputs.dry}', steps, { branch: 'main', tries: 3, dry: false }))
      .toBe('Do Fix the parser on main, 3 tries, dry false')
  })

  it('substitutes once, so a step output that reads like a template stays as it is', () => {
    const quoting = [{ stepId: 'echo', status: 'done' as const, output: 'it said ${inputs.secret}' }]
    expect(renderTemplate('${steps.echo.output} for ${inputs.who}', quoting, { secret: 'hunter2', who: 'me' })).toBe('it said ${inputs.secret} for me')
  })

  it('reads an input left out as empty', () => {
    expect(renderTemplate('Focus: ${inputs.focus}.', steps, {})).toBe('Focus: .')
  })

  it('refuses a step that is not in the run, or not done', () => {
    expect(() => renderTemplate('${steps.ghost.output}', steps)).toThrow("invalid template reference 'ghost'")
    expect(() => renderTemplate('${steps.route.output}', steps)).toThrow("template reference 'route' points to a skipped step")
  })

  it('reads a field of a step’s structured output, a string as it is and anything else as JSON', () => {
    const counted = [{ stepId: 'count', status: 'done' as const, output: '{}', structured: { commits: ['a1', 'b2'], total: 2, who: { name: 'Copilot' } } }]
    expect(renderTemplate('${steps.count.output.total} by ${steps.count.output.who.name}: ${steps.count.output.commits} first ${steps.count.output.commits.0}', counted))
      .toBe('2 by Copilot: ["a1","b2"] first a1')
  })

  it('refuses a field the output doesn’t have', () => {
    const counted = [{ stepId: 'count', status: 'done' as const, output: '{}', structured: { total: 2 } }]
    expect(() => renderTemplate('${steps.count.output.commit_count}', counted)).toThrow("'${steps.count.output.commit_count}' reads nothing: the output of 'count' has no such field")
    expect(() => renderTemplate('${steps.plan.output.total}', steps)).toThrow('has no such field')
  })

  it('leaves text without a template alone', () => {
    expect(renderTemplate('echo $HOME ${not.a.template}', steps)).toBe('echo $HOME ${not.a.template}')
    expect(renderTemplate(undefined, steps)).toBe('')
  })
})

describe('rendering a with table', () => {
  it('substitutes into a with table, leaving anything that is not a string alone', () => {
    expect(renderWith({ command: 'echo ${inputs.issue}', timeoutMs: 5 }, [], { issue: 'hi' }))
      .toEqual({ command: 'echo hi', timeoutMs: 5 })
    expect(renderWith(undefined, [], {})).toBeUndefined()
  })
})
