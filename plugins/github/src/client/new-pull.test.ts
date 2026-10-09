import { describe, expect, it } from 'vitest'
import { humaniseBranch, prefillPull } from './new-pull.ts'

const commit = (subject: string, body = '') => ({ sha: subject, subject, body })

describe('humaniseBranch', () => {
  it('reads the last segment as words with a capital first letter', () => {
    expect(humaniseBranch('feature/add-dark_mode')).toBe('Add dark mode')
    expect(humaniseBranch('fix-login')).toBe('Fix login')
  })

  it('keeps a branch that has no words as it is', () => {
    expect(humaniseBranch('feature/--')).toBe('feature/--')
  })
})

describe('prefillPull', () => {
  it("takes one commit's subject as the title and its body as the body", () => {
    expect(prefillPull([commit('Add the widget list', 'It was missing.')], 'feature/widgets')).toEqual({ title: 'Add the widget list', body: 'It was missing.' })
  })

  it('titles several commits by the branch and lists their subjects as the body', () => {
    expect(prefillPull([commit('Add a'), commit('Add b')], 'feature/widget-list')).toEqual({ title: 'Widget list', body: '- Add a\n- Add b' })
  })

  it('titles a branch with no commits yet by its name, with no body', () => {
    expect(prefillPull([], 'widget-list')).toEqual({ title: 'Widget list', body: '' })
  })
})
