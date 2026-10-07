import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { Composer } from '@gouda/plugin-agents/client/Composer.tsx'
import { RequestCard } from '@gouda/plugin-agents/client/RequestCard.tsx'
import { SessionTabs } from '@gouda/plugin-agents/client/SessionTabs.tsx'
import type { Session } from '@gouda/protocol/domain.ts'

afterEach(cleanup)

const permission = {
  type: 'request' as const,
  requestId: 'r1',
  kind: 'permission' as const,
  title: 'Run rm -rf build',
  options: [
    { id: 'allow', label: 'Allow', kind: 'allow_once' as const },
    { id: 'reject', label: 'Reject', kind: 'reject_once' as const },
  ],
}

test('number keys answer the live request', () => {
  const onAnswer = vi.fn()
  render(() => <RequestCard request={permission} live onAnswer={onAnswer} />)
  fireEvent.keyDown(window, { key: '2' })
  expect(onAnswer).toHaveBeenCalledWith({ optionId: 'reject' })
})

test('number keys are ignored while typing, or when the card is not live', () => {
  const onAnswer = vi.fn()
  render(() => (
    <>
      <RequestCard request={permission} live={false} onAnswer={onAnswer} />
      <textarea aria-label="draft" />
    </>
  ))
  fireEvent.keyDown(window, { key: '1' })
  fireEvent.keyDown(screen.getByLabelText('draft'), { key: '1' })
  expect(onAnswer).not.toHaveBeenCalled()
})

test('a question offers its options plus "type something else"', () => {
  const onAnswer = vi.fn()
  const onTypeInstead = vi.fn()
  const question = {
    type: 'request' as const,
    requestId: 'q1',
    kind: 'question' as const,
    title: 'Validate when?',
    questions: [{ id: 'when', prompt: 'Validate on blur or submit?', options: [{ id: 'blur', label: 'On blur' }, { id: 'submit', label: 'On submit' }] }],
  }
  render(() => <RequestCard request={question} live onAnswer={onAnswer} onTypeInstead={onTypeInstead} />)
  expect(screen.getByText('Validate on blur or submit?')).toBeTruthy()
  fireEvent.click(screen.getByText('On submit'))
  expect(onAnswer).toHaveBeenCalledWith({ answers: { when: 'On submit' } })
  fireEvent.keyDown(window, { key: '3' })
  expect(onTypeInstead).toHaveBeenCalled()
})

test('enter sends, shift-enter does not, and the send button reflects the draft', async () => {
  const onSend = vi.fn().mockResolvedValue(true)
  render(() => <Composer placeholder="Tell Claude" running={false} onSend={onSend} onInterrupt={() => {}} />)
  const input = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  const send = screen.getByTitle('Send')
  expect(send.getAttribute('data-variant')).toBe('quiet')

  fireEvent.input(input, { target: { value: 'line one' } })
  expect(send.getAttribute('data-variant')).toBe('filled')
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(onSend).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onSend).toHaveBeenCalledWith('line one')
  await Promise.resolve()
  await Promise.resolve()
  expect(input.value).toBe('')
})

test('escape interrupts only while running, and sending is blocked mid-turn', () => {
  const onInterrupt = vi.fn()
  const onSend = vi.fn()
  render(() => <Composer placeholder="x" running onSend={onSend} onInterrupt={onInterrupt} />)
  const input = screen.getByLabelText('Prompt')
  fireEvent.input(input, { target: { value: 'more' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onSend).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(onInterrupt).toHaveBeenCalled()
})

const session = (id: string, state: Session['state']): Session => ({
  id, worktreeId: 'w', title: id, harness: 'claude', acpSessionId: null, state, order: 0, createdAt: 0, closedAt: null,
})

test('tabs show each session state and close on demand', () => {
  const onClose = vi.fn()
  const onSelect = vi.fn()
  render(() => (
    <SessionTabs sessions={[session('a', 'running'), session('b', 'needs_input')]} activeId="a" onSelect={onSelect} onNew={() => {}} onClose={onClose} onRename={() => {}} />
  ))
  const tabs = screen.getAllByRole('tab')
  expect(tabs.map((t) => t.querySelector('.tab-dot')!.getAttribute('data-state'))).toEqual(['running', 'needs_input'])
  expect(tabs[0]!.getAttribute('aria-selected')).toBe('true')
  fireEvent.click(tabs[1]!)
  expect(onSelect).toHaveBeenCalledWith('b')
  fireEvent.click(tabs[1]!.querySelector('.tab-close')!)
  expect(onClose).toHaveBeenCalledWith('b')
})

test('double-clicking a tab renames the session; Escape leaves it alone', async () => {
  const onRename = vi.fn()
  const sessions: Session[] = [{ id: 's1', worktreeId: 'w', title: 'Fix the checkout flow', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }]
  render(() => <SessionTabs sessions={sessions} activeId="s1" onSelect={() => {}} onNew={() => {}} onClose={() => {}} onRename={onRename} />)
  expect(screen.getByRole('tab').getAttribute('title')).toBe('Fix the checkout flow')

  fireEvent.dblClick(screen.getByText('Fix the checkout flow'))
  const input = screen.getByLabelText('Session title') as HTMLInputElement
  fireEvent.input(input, { target: { value: 'Checkout' } })
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(onRename).not.toHaveBeenCalled()

  fireEvent.dblClick(screen.getByText('Fix the checkout flow'))
  const again = screen.getByLabelText('Session title') as HTMLInputElement
  fireEvent.input(again, { target: { value: '  Checkout  ' } })
  fireEvent.keyDown(again, { key: 'Enter' })
  expect(onRename).toHaveBeenCalledTimes(1)
  expect(onRename).toHaveBeenCalledWith('s1', 'Checkout')
})
