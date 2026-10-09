import { cleanup, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session, Usage } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord } from '@gouda/plugin-agents/contract/events.ts'
import { mountShell } from './editor-support.tsx'

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

const spent = (extra: Partial<Usage> = {}): Usage => ({ inputTokens: 210_000, cacheReadTokens: 1_400_000, outputTokens: 12_000, costUsd: 1.24, turns: 18, ...extra })

const session = (extra: Partial<Session> = {}): Session => ({
  id: 's1', worktreeId: 'w1', title: 'Header fix', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null, ...extra,
})

const record = (seq: number, event: AgentEventRecord['event']): AgentEventRecord => ({ sessionId: 's1', seq, at: 0, event })

function mount(sessions: Session[], records: AgentEventRecord[] = []) {
  return mountShell({ '/v1/sessions': sessions, '/v1/sessions/s1/events': records, '/v1/sessions/s1/commands': [] })
}

const header = () => document.querySelector<HTMLElement>('.session-usage')
const turnLines = () => [...document.querySelectorAll('.turn-usage')].map((line) => line.textContent)

test("the header shows the selected session's usage, with cache reads and how full its context is in the tooltip", async () => {
  mount([session({ usage: spent(), contextWindow: { used: 84_000, size: 200_000 } })])
  await waitFor(() => expect(header()?.textContent).toBe('$1.24 · 18 turns · 210k in, 12k out'))
  expect(header()!.title).toBe('$1.24 · 18 turns · 210k in, 12k out · 1.4M cache reads · 84k of 200k context')
})

test('the usage line keeps up as the session spends, and is absent before its first turn', async () => {
  const fake = mount([session()])
  await waitFor(() => expect(document.querySelector('.tabstrip')).toBeTruthy())
  expect(header()).toBeNull()

  fake.emit('agents:session', session({ state: 'running', usage: spent({ turns: 1, costUsd: 0.1, inputTokens: 900, outputTokens: 40 }) }))
  await waitFor(() => expect(header()?.textContent).toBe('$0.10 · 1 turn · 900 in, 40 out'))
  fake.emit('agents:session', session({ usage: spent({ turns: 1, costUsd: 0.15, inputTokens: 900, outputTokens: 40 }) }))
  await waitFor(() => expect(header()?.textContent).toBe('$0.15 · 1 turn · 900 in, 40 out'))
})

test('each completed turn says what it spent, and a cost that lands later updates it', async () => {
  const turnSpend = spent({ turns: 1, costUsd: 0.25, inputTokens: 1500, outputTokens: 400 })
  const fake = mount([session({ usage: turnSpend })], [
    record(1, { type: 'user_message', text: 'fix it' }),
    record(2, { type: 'assistant_message', text: 'Fixed.' }),
    record(3, { type: 'turn_completed', stopReason: 'end_turn', usage: turnSpend }),
    record(4, { type: 'user_message', text: 'and now?' }),
    record(5, { type: 'assistant_message', text: 'Working on it.' }),
  ])
  await waitFor(() => expect(turnLines()).toEqual(['$0.25 · 1 turn · 2k in, 400 out']))

  fake.emit('agents:event', record(3, { type: 'turn_completed', stopReason: 'end_turn', usage: { ...turnSpend, costUsd: 0.35 } }))
  await waitFor(() => expect(turnLines()).toEqual(['$0.35 · 1 turn · 2k in, 400 out']))
})
