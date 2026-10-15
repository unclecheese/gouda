import { expect, test } from 'vitest'
import { formElicitationResponse, normalizeFormElicitation } from '../src/server/formElicitation.ts'

const other = { type: 'string', title: 'Other', description: 'Type your own answer instead of choosing an option above (optional).' }

/** Two questions as Claude's adapter asks them, each followed by its free-text Other field. */
const asked = {
  message: 'Please answer the following questions.',
  requestedSchema: {
    type: 'object',
    properties: {
      question_0: { type: 'string', title: 'When', description: 'Validate when?', oneOf: [{ const: 'On blur', title: 'On blur' }, { const: 'On submit', title: 'On submit' }] },
      question_0_custom: other,
      question_1: { type: 'array', title: 'Fixes', description: 'Which fixes?', items: { anyOf: [{ const: 'Rename', title: 'Rename' }, { const: 'Inline', title: 'Inline' }] } },
      question_1_custom: other,
    },
  },
}

test('each question’s Other field is answered by the question itself, not asked after it', () => {
  const event = normalizeFormElicitation('r1', asked)
  expect(event.type === 'request' && event.questions?.map((q) => q.id)).toEqual(['question_0', 'question_1'])
})

test('an answer typed instead of picking goes in the question’s Other field', () => {
  expect(formElicitationResponse(asked, { answers: { question_0: 'On change', question_1: ['Tidy the tests'] } })).toEqual({
    action: 'accept',
    content: { question_0_custom: 'On change', question_1_custom: 'Tidy the tests' },
  })
})

test('picked options answer the question, with anything typed beside them', () => {
  expect(formElicitationResponse(asked, { answers: { question_0: 'On blur', question_1: ['Rename', 'and tidy the tests'] } })).toEqual({
    action: 'accept',
    content: { question_0: 'On blur', question_1: ['Rename', 'and tidy the tests'] },
  })
})

test('a free-text field that isn’t a question’s Other is still asked', () => {
  const request = { message: 'Details', requestedSchema: { type: 'object', properties: { note_custom: other } } }
  const event = normalizeFormElicitation('r1', request)
  expect(event.type === 'request' && event.questions?.map((q) => q.id)).toEqual(['note_custom'])
})
