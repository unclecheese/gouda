import { beforeEach, expect, test } from 'vitest'
import { forgetContextSync, pillText, recordSent, syncStatus } from './contextSync.ts'

beforeEach(forgetContextSync)

test('the pill says when context was sent, or how many sections changed since', () => {
  expect(pillText(syncStatus('s', { notes: 'a' }))).toBe('Not sent yet')
  recordSent('s', { notes: 'a', pr: 'b' }, 0)
  expect(pillText(syncStatus('s', { notes: 'a', pr: 'b' }), 20_000)).toBe('Sent just now')
  expect(pillText(syncStatus('s', { notes: 'a', pr: 'b' }), 5 * 60_000)).toBe('Sent 5m ago')
  expect(pillText(syncStatus('s', { notes: 'a', pr: 'c' }))).toBe('1 change since you sent it')
  expect(pillText(syncStatus('s', { notes: 'x', docs: 'd' }))).toBe('3 changes since you sent it')
  expect(syncStatus('other', { notes: 'a' })).toEqual({ kind: 'never' })
})
