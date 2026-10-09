import { expect, test } from 'vitest'
import { typeAt } from './json-schema.ts'

const schema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    count: { type: 'integer' },
    tests: { type: 'array', items: { type: 'object', properties: { 'a/b': { enum: ['x', 'y'] } } } },
    loose: {},
  },
}

test('typeAt reads the type a schema gives the value at a pointer', () => {
  expect(typeAt(schema)).toBe('object')
  expect(typeAt(schema, '/ok')).toBe('boolean')
  expect(typeAt(schema, '/count')).toBe('number')
  expect(typeAt(schema, '/tests')).toBe('array')
  expect(typeAt(schema, '/tests/0/a~1b')).toBe('string')
  expect(typeAt(schema, '/loose')).toBeUndefined()
  expect(typeAt(schema, '/missing')).toBeUndefined()
  expect(typeAt(undefined, '/ok')).toBeUndefined()
})
