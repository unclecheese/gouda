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

test('a request to post shows what would be posted, as written', () => {
  const asked = { ...permission, title: 'Reply on src/a.ts:4', body: 'Renamed it.\n\n- and the tests' }
  render(() => <RequestCard request={asked} live onAnswer={vi.fn()} />)
  expect(screen.getByText('Reply on src/a.ts:4')).toBeTruthy()
  expect(screen.getByLabelText('To be posted').textContent).toBe('Renamed it.\n\n- and the tests')
})

test('a request with nothing to post shows no body', () => {
  render(() => <RequestCard request={permission} live onAnswer={vi.fn()} />)
  expect(screen.queryByLabelText('To be posted')).toBeNull()
})

const single = {
  type: 'request' as const,
  requestId: 'q1',
  kind: 'question' as const,
  title: 'Validate when?',
  options: [{ id: 'decline', label: 'Skip', kind: 'reject_once' as const }],
  questions: [{ id: 'when', prompt: 'Validate on blur or submit?', options: [{ id: 'blur', label: 'On blur' }, { id: 'submit', label: 'On submit' }] }],
}

const multi = {
  type: 'request' as const,
  requestId: 'q2',
  kind: 'question' as const,
  title: 'Which comments should I address?',
  options: [{ id: 'decline', label: 'Skip', kind: 'reject_once' as const }],
  questions: [
    { id: 'question_0', prompt: 'Comments', multiple: true, options: [{ id: 'a', label: 'Direct-insert NOW' }, { id: 'b', label: 'Random refDate' }, { id: 'c', label: 'Rename helper' }] },
    { id: 'question_0_custom', header: 'Other', prompt: 'Type your own answer instead of choosing an option above (optional).' },
  ],
}

test('a question answers with the option picked, by click or number key', () => {
  const onAnswer = vi.fn()
  render(() => <RequestCard request={single} live onAnswer={onAnswer} />)
  expect(screen.getByText('Validate on blur or submit?')).toBeTruthy()
  fireEvent.keyDown(window, { key: '2' })
  expect(onAnswer).toHaveBeenCalledWith({ answers: { when: 'On submit' } })
})

test('"type something else" answers a question in your own words', () => {
  const onAnswer = vi.fn()
  render(() => <RequestCard request={single} live onAnswer={onAnswer} />)
  fireEvent.click(screen.getByText('Type something else…'))
  const input = screen.getByLabelText('Your answer')
  fireEvent.input(input, { target: { value: 'On change' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onAnswer).toHaveBeenCalledWith({ answers: { when: 'On change' } })
})

test('a multi-select question takes several options, then moves on to an optional text question', () => {
  const onAnswer = vi.fn()
  render(() => <RequestCard request={multi} live onAnswer={onAnswer} />)
  fireEvent.click(screen.getByText('Direct-insert NOW'))
  fireEvent.keyDown(window, { key: '3' })
  expect(onAnswer).not.toHaveBeenCalled()
  expect(screen.getByText('Direct-insert NOW').closest('button')!.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByText('Continue'))

  expect(screen.getByText(/Type your own answer/)).toBeTruthy()
  const input = screen.getByLabelText('Your answer')
  fireEvent.input(input, { target: { value: 'and tidy the tests' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onAnswer).toHaveBeenCalledWith({ answers: { question_0: ['Direct-insert NOW', 'Rename helper'], question_0_custom: 'and tidy the tests' } })
})

test('an optional text question can be left blank', () => {
  const onAnswer = vi.fn()
  render(() => <RequestCard request={multi} live onAnswer={onAnswer} />)
  fireEvent.click(screen.getByText('Random refDate'))
  fireEvent.click(screen.getByText('Continue'))
  fireEvent.click(screen.getByText('Continue'))
  expect(onAnswer).toHaveBeenCalledWith({ answers: { question_0: ['Random refDate'] } })
})

test('the whole form can be skipped', () => {
  const onAnswer = vi.fn()
  render(() => <RequestCard request={multi} live onAnswer={onAnswer} />)
  fireEvent.click(screen.getByText('Skip'))
  expect(onAnswer).toHaveBeenCalledWith({ optionId: 'decline' })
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

const MODES = [
  { id: 'default', name: 'Default', description: 'Standard behavior, prompts for dangerous operations' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'plan', name: 'Plan Mode' },
  { id: 'bypassPermissions', name: 'Bypass Permissions' },
]

test('the permission picker lists the session’s modes, shows the current one and changes it', () => {
  const onMode = vi.fn()
  render(() => <Composer placeholder="x" running={false} mode="acceptEdits" modes={MODES} onMode={onMode} onSend={vi.fn()} onInterrupt={() => {}} />)
  const picker = screen.getByLabelText('Permission mode') as HTMLSelectElement
  expect([...picker.options].map((o) => o.textContent)).toEqual(['Default', 'Accept edits', 'Plan', 'Bypass permissions (dangerous)'])
  expect(picker.value).toBe('acceptEdits')
  expect(screen.queryByRole('alert')).toBeNull()

  fireEvent.change(picker, { target: { value: 'plan' } })
  expect(onMode).toHaveBeenCalledWith('plan')
})

test('bypassing permissions warns in one line', () => {
  render(() => <Composer placeholder="x" running={false} mode="bypassPermissions" modes={MODES} onMode={vi.fn()} onSend={vi.fn()} onInterrupt={() => {}} />)
  expect(screen.getByRole('alert').textContent).toMatch(/^Bypass permissions: Claude runs commands and edits files without asking\.$/)
  expect(screen.getByLabelText('Permission mode').hasAttribute('data-danger')).toBe(true)
})

test('a session whose mode can’t change shows it read-only, and one with no modes yet shows no picker', () => {
  render(() => <Composer placeholder="x" running={false} mode="default" modes={MODES} onSend={vi.fn()} onInterrupt={() => {}} />)
  const picker = screen.getByLabelText('Permission mode') as HTMLSelectElement
  expect(picker.disabled).toBe(true)
  expect(picker.value).toBe('default')
  cleanup()

  render(() => <Composer placeholder="x" running={false} onSend={vi.fn()} onInterrupt={() => {}} />)
  expect(screen.queryByLabelText('Permission mode')).toBeNull()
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

const COMMANDS = [
  { name: 'review', description: 'Review the current branch', hint: '[base]' },
  { name: 'tdd', description: 'Test-driven development' },
  { name: 'triage', description: 'Triage issues' },
]

function composer(onSend = vi.fn().mockResolvedValue(true)) {
  render(() => <Composer placeholder="Tell Claude" running={false} commands={COMMANDS} onSend={onSend} onInterrupt={() => {}} />)
  const input = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  const type = (value: string) => fireEvent.input(input, { target: { value, selectionStart: value.length } })
  const shown = () => [...document.querySelectorAll('.command-row .command-name')].map((e) => e.textContent)
  return { input, type, shown, onSend }
}

test('a slash at the start offers matching commands and skills', () => {
  const { type, shown } = composer()
  type('/')
  expect(shown()).toEqual(['/review', '/tdd', '/triage'])
  type('/t')
  expect(shown()).toEqual(['/tdd', '/triage'])
  type('/tdd now')
  expect(shown()).toEqual([])
  type('see /t')
  expect(shown()).toEqual([])
})

test('enter or tab completes the highlighted command instead of sending', () => {
  const { input, type, onSend } = composer()
  type('/t')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(input.value).toBe('/triage ')
  expect(onSend).not.toHaveBeenCalled()
  type('/rev')
  fireEvent.keyDown(input, { key: 'Tab' })
  expect(input.value).toBe('/review ')
})

test('escape closes the list and enter then sends as typed', () => {
  const { input, type, shown, onSend } = composer()
  type('/tdd')
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(shown()).toEqual([])
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onSend).toHaveBeenCalledWith('/tdd')
})

test('clicking a command completes it', () => {
  const { input, type } = composer()
  type('/')
  fireEvent.mouseDown(screen.getByText('/tdd'))
  expect(input.value).toBe('/tdd ')
})
