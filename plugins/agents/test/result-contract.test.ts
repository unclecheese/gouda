import { expect, test } from 'vitest'
import { parseStructuredResult, promptWithResultContract, turnText, validResultSchema } from '../src/server/result-contract.ts'

const schema = {
  type: 'object',
  properties: { verdict: { type: 'string', enum: ['pass', 'fail'] } },
  required: ['verdict'],
  additionalProperties: false,
}

test('the contract is added to a prompt, and only schema-valid JSON comes back', () => {
  expect(promptWithResultContract('Inspect.', schema)).toContain(JSON.stringify(schema))
  expect(promptWithResultContract('Inspect.', undefined)).toBe('Inspect.')
  expect(parseStructuredResult('```json\n{"verdict":"pass"}\n```', schema)).toEqual({ verdict: 'pass' })
  expect(parseStructuredResult('```json\n{"verdict":"maybe"}\n```', schema)).toBeNull()
  expect(parseStructuredResult('```json\n{"verdict":"pass","extra":true}\n```', schema)).toBeNull()
})

test('a reply without a fenced block is read from its outermost braces', () => {
  expect(parseStructuredResult('Done. {"verdict":"fail"} is my answer.', schema)).toEqual({ verdict: 'fail' })
  expect(parseStructuredResult('Still working on it.', schema)).toBeNull()
  expect(parseStructuredResult('{"verdict":"pass"}', undefined)).toBeNull()
})

test('a schema nothing can be checked against is refused', () => {
  expect(validResultSchema(schema)).toBe(true)
  expect(validResultSchema({ type: 'nonsense' })).toBe(false)
})

test('material follows the prompt under its label, and the context block comes last', () => {
  expect(turnText('Fix it.', undefined, [{ label: 'Output of Plan', content: 'the plan' }], '# Worktree: w')).toMatch(
    /^Fix it\.\n\n## Output of Plan\n<pasted_content id="\w+">\nthe plan\n<\/pasted_content id="\w+">\n\n# Worktree: w$/,
  )
  expect(turnText('Fix it.', undefined, [], null)).toBe('Fix it.')
})
