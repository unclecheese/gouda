import { describe, expect, it } from 'vitest'
import { renderTemplate, renderWith, type TemplateStep } from './templates.ts'

const steps: TemplateStep[] = [
  { stepId: 'plan', status: 'done', output: 'Fix the parser' },
  { stepId: 'route', status: 'skipped', output: '' },
]

describe('rendering a template', () => {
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
