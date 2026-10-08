import { expect, test } from 'vitest'
import type { AgentEvent, AgentEventRecord } from '../contract/events.ts'
import { currentActivity, pendingRequest, toBlocks, toolSubject, toolVerb } from './model.ts'

let seq = 0
const rec = (event: AgentEvent): AgentEventRecord => ({ sessionId: 's', seq: ++seq, event, at: seq * 1000 })

test('user prompts and agent output alternate as blocks, with consecutive tools grouped', () => {
  const blocks = toBlocks([
    rec({ type: 'user_message', text: 'do it' }),
    rec({ type: 'assistant_message', text: 'Reading.' }),
    rec({ type: 'tool', tool: { id: 'a', title: 'Read a', kind: 'read', status: 'completed' } }),
    rec({ type: 'tool', tool: { id: 'b', title: 'Read b', kind: 'read', status: 'completed' } }),
    rec({ type: 'assistant_message', text: 'Done.' }),
    rec({ type: 'turn_completed', stopReason: 'end_turn' }),
    rec({ type: 'user_message', text: 'again' }),
  ])
  expect(blocks.map((b) => b.kind)).toEqual(['user', 'agent', 'user'])
  const agent = blocks[1] as Extract<(typeof blocks)[number], { kind: 'agent' }>
  expect(agent.items.map((i) => i.kind)).toEqual(['text', 'tools', 'text'])
  expect(agent.items[1]).toMatchObject({ tools: [{ id: 'a' }, { id: 'b' }] })
  expect(agent.endedAt).not.toBeNull()
})

test('an interrupted turn says so', () => {
  const blocks = toBlocks([rec({ type: 'user_message', text: 'x' }), rec({ type: 'assistant_message', text: 'hm' }), rec({ type: 'turn_completed', stopReason: 'cancelled' })])
  expect((blocks[1] as { items: Array<{ kind: string; message?: string }> }).items.at(-1)).toMatchObject({ kind: 'notice', message: 'Interrupted.' })
})

test('the pending request is the latest unresolved one', () => {
  const ask: AgentEvent = { type: 'request', requestId: 'r2', kind: 'permission', title: 'ok?' }
  expect(pendingRequest([rec({ type: 'request', requestId: 'r1', kind: 'permission', title: 'a', resolution: { optionId: 'x' } }), rec(ask)])).toEqual(ask)
  expect(pendingRequest([rec({ type: 'request', requestId: 'r1', kind: 'permission', title: 'a', resolution: { optionId: 'x' } })])).toBeNull()
})

test('current activity is the latest unfinished tool in this turn', () => {
  expect(currentActivity([
    rec({ type: 'user_message', text: 'x' }),
    rec({ type: 'tool', tool: { id: 'a', title: 'Edit PromoCodeField.tsx', status: 'running' } }),
  ])).toBe('Edit PromoCodeField.tsx')
  expect(currentActivity([rec({ type: 'tool', tool: { id: 'a', title: 'old', status: 'running' } }), rec({ type: 'user_message', text: 'x' })])).toBeNull()
})

test('tool rows read as verb and subject', () => {
  expect(toolVerb({ id: 'a', title: 't', kind: 'execute' })).toBe('bash')
  expect(toolVerb({ id: 'a', title: 't' })).toBe('tool')
  expect(toolSubject({ id: 'a', title: 'Read file', path: 'src/a.ts' })).toBe('src/a.ts')
  expect(toolSubject({ id: 'a', title: 'Thinking' })).toBe('Thinking')
})

test('a row that names its own verb and subject reads that way', () => {
  const call = { id: 'a', title: 'Read note plan', kind: 'other', verb: 'read', subject: 'note plan' }
  expect([toolVerb(call), toolSubject(call)]).toEqual(['read', 'note plan'])
})

test('an interrupt before any output still shows once', () => {
  const blocks = toBlocks([rec({ type: 'user_message', text: 'x' }), rec({ type: 'turn_completed', stopReason: 'cancelled' })])
  expect(blocks[1]).toMatchObject({ kind: 'agent', items: [{ kind: 'notice', message: 'Interrupted.' }] })
})
