import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, expect, test, vi } from 'vitest'
import type { AgentEvent, AgentEventRecord } from '@gouda/plugin-agents/contract/events.ts'
import type { AgentsApi } from '@gouda/plugin-agents/client/api.ts'
import { AgentView } from '@gouda/plugin-agents/client/AgentView.tsx'
import { Composer } from '@gouda/plugin-agents/client/Composer.tsx'
import { SETTLE_MS } from '@gouda/plugin-agents/client/SessionSettings.tsx'
import { createDrafts } from '@gouda/plugin-agents/client/drafts.ts'
import type { PeekControls } from '@gouda/plugin-agents/client/peek.ts'
import { RequestCard } from '@gouda/plugin-agents/client/RequestCard.tsx'
import { SessionTabs } from '@gouda/plugin-agents/client/SessionTabs.tsx'
import { Transcript } from '@gouda/plugin-agents/client/Transcript.tsx'
import { createTranscripts } from '@gouda/plugin-agents/client/transcripts.ts'
import { STEP_SETTINGS_FIXED, type Session } from '@gouda/protocol/domain.ts'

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

test('a multi-select question takes several options until Continue', () => {
  const onAnswer = vi.fn()
  render(() => <RequestCard request={multi} live onAnswer={onAnswer} />)
  fireEvent.click(screen.getByText('Direct-insert NOW'))
  fireEvent.keyDown(window, { key: '3' })
  expect(onAnswer).not.toHaveBeenCalled()
  expect(screen.getByText('Direct-insert NOW').closest('button')!.getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByText('Continue'))
  expect(onAnswer).toHaveBeenCalledWith({ answers: { question_0: ['Direct-insert NOW', 'Rename helper'] } })
})

test('a multi-select question takes something typed beside the options picked', () => {
  const onAnswer = vi.fn()
  render(() => <RequestCard request={multi} live onAnswer={onAnswer} />)
  fireEvent.click(screen.getByText('Random refDate'))
  fireEvent.click(screen.getByText('Type something else…'))
  const input = screen.getByLabelText('Your answer')
  fireEvent.input(input, { target: { value: 'and tidy the tests' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onAnswer).toHaveBeenCalledWith({ answers: { question_0: ['Random refDate', 'and tidy the tests'] } })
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
  const send = screen.getByRole('button', { name: 'Send' })
  expect(send.getAttribute('data-variant')).toBe('quiet')

  fireEvent.input(input, { target: { value: 'line one' } })
  expect(send.getAttribute('data-variant')).toBe('filled')
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(onSend).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onSend).toHaveBeenCalledWith('line one', [])
  await Promise.resolve()
  await Promise.resolve()
  expect(input.value).toBe('')
})

test('sending mid-turn goes through, by enter or the button, and escape still interrupts', async () => {
  const onInterrupt = vi.fn()
  const onSend = vi.fn().mockResolvedValue(true)
  render(() => <Composer placeholder="x" running onSend={onSend} onInterrupt={onInterrupt} />)
  const input = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  const send = screen.getByRole('button', { name: 'Send' })
  fireEvent.input(input, { target: { value: 'more' } })
  expect(send.getAttribute('aria-disabled')).toBe('false')
  expect(send.title).toMatch(/after this turn/)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onSend).toHaveBeenCalledWith('more', [])
  await Promise.resolve()
  await Promise.resolve()
  fireEvent.input(input, { target: { value: 'and more' } })
  fireEvent.click(send)
  expect(onSend).toHaveBeenLastCalledWith('and more', [])
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(onInterrupt).toHaveBeenCalled()
})

test('when sending can’t work, the send button says why, and a closed session says so in the bar', () => {
  const onSend = vi.fn()
  const [closed, setClosed] = createSignal(false)
  render(() => <Composer placeholder="x" running={false} closed={closed()} onSend={onSend} onInterrupt={() => {}} />)
  const send = screen.getByRole('button', { name: 'Send' })
  expect(send.getAttribute('aria-disabled')).toBe('true')
  expect(send.title).toBe('Type a message')
  expect(document.querySelector('.composer-hint')).toBeNull()
  fireEvent.click(send)
  fireEvent.keyDown(screen.getByLabelText('Prompt'), { key: 'Enter' })
  expect(onSend).not.toHaveBeenCalled()

  setClosed(true)
  expect(send.title).toBe('This session is closed')
  expect(screen.getByText('This session is closed', { selector: '.composer-hint' })).toBeTruthy()
})

test('queued prompts show after the turn as queued, and each can be removed', () => {
  const onUnqueue = vi.fn()
  render(() => (
    <Transcript
      api={{ blob: async () => new Blob() }}
      session={session('s1', 'running')}
      root="/w"
      records={[]}
      queued={[{ id: 'q1', text: 'then the tests' }, { id: 'q2', text: 'and the docs' }]}
      onAnswer={() => {}}
      onUnqueue={onUnqueue}
      onPeek={() => {}}
      onOpenUrl={() => {}}
    />
  ))
  const queued = screen.getByText('then the tests').closest('[data-queued]') as HTMLElement
  expect(queued.textContent).toContain('queued')
  fireEvent.click(within(queued).getByRole('button', { name: 'Remove from queue' }))
  expect(onUnqueue).toHaveBeenCalledWith('q1')
  expect(within(queued).queryByRole('button', { name: 'Start now in a new session' })).toBeNull()
})

test('a transcript at its end stays there as its turns settle their size, and one scrolled up is left where it is', () => {
  let resized: (entries: ResizeObserverEntry[]) => void = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: (entries: ResizeObserverEntry[]) => void) {
      resized = callback
    }
    observe() {}
    disconnect() {}
  })
  render(() => (
    <Transcript api={{ blob: async () => new Blob() }} session={session('s1', 'idle')} root="/w" records={[]} onAnswer={() => {}} onPeek={() => {}} onOpenUrl={() => {}} />
  ))
  const scroller = document.querySelector('.transcript') as HTMLElement
  let height = 5000
  Object.defineProperty(scroller, 'scrollHeight', { get: () => height })
  Object.defineProperty(scroller, 'clientHeight', { get: () => 500 })

  resized([])
  expect(scroller.scrollTop).toBe(5000)

  scroller.scrollTop = 1000
  fireEvent.scroll(scroller)
  height = 7000
  resized([])
  expect(scroller.scrollTop).toBe(1000)
  vi.unstubAllGlobals()
})

test('a queued prompt can be started now in a new session', () => {
  const onBranch = vi.fn()
  render(() => (
    <Transcript
      api={{ blob: async () => new Blob() }}
      session={session('s1', 'running')}
      root="/w"
      records={[]}
      queued={[{ id: 'q1', text: 'then the tests' }, { id: 'q2', text: 'and the docs' }]}
      onAnswer={() => {}}
      onBranch={onBranch}
      onPeek={() => {}}
      onOpenUrl={() => {}}
    />
  ))
  const queued = screen.getByText('and the docs').closest('[data-queued]') as HTMLElement
  fireEvent.click(within(queued).getByRole('button', { name: 'Start now in a new session' }))
  expect(onBranch).toHaveBeenCalledWith('q2')
})

function fakeApi() {
  const handlers = new Map<string, Set<(payload: any) => void>>()
  const api = {
    get: vi.fn(async (_path: string): Promise<unknown> => []),
    blob: vi.fn(async () => new Blob()),
    post: vi.fn(async () => ({ queued: true })),
    put: vi.fn(async () => null),
    patch: vi.fn(async () => null),
    del: vi.fn(async () => null),
    on: (channel: string, handler: (payload: any) => void) => {
      const set = handlers.get(channel) ?? new Set()
      handlers.set(channel, set.add(handler))
      return () => set.delete(handler)
    },
  }
  return { api: api as unknown as AgentsApi & typeof api, emit: (channel: string, payload: unknown) => handlers.get(channel)?.forEach((handler) => handler(payload)) }
}

const noPeek: PeekControls = {
  current: () => null, open: () => {}, close: () => {}, reload: () => {}, back: () => {}, forward: () => {},
  read: async () => { throw new Error('no peek') }, image: async () => new Blob(), openInEditor: () => {}, reveal: () => {}, width: () => null, setWidth: () => {},
}

test('a prompt sent while Claude is working is posted, shows as queued, and can be taken back or started now', async () => {
  const { api, emit } = fakeApi()
  const onError = vi.fn()
  const onBranch = vi.fn()
  const transcripts = createTranscripts(api)
  const drafts = createDrafts()
  const sessions = [session('s1', 'running')]
  render(() => (
    <AgentView
      api={api}
      transcripts={transcripts}
      drafts={drafts}
      worktreeId="w"
      worktreeName="main"
      worktreePath="/w"
      sessions={sessions}
      activeId="s1"
      onSelect={() => {}}
      onNew={() => {}}
      onClose={() => {}}
      onBranch={onBranch}
      onError={onError}
      peek={noPeek}
      onOpenUrl={() => {}}
    />
  ))
  const input = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  fireEvent.input(input, { target: { value: 'then the tests' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(api.post).toHaveBeenCalledWith('/v1/sessions/s1/prompt', { text: 'then the tests' })
  await waitFor(() => expect(input.value).toBe(''))

  emit('agents:queue', { sessionId: 's1', queue: [{ id: 'q1', text: 'then the tests' }] })
  const queued = (await screen.findByText('then the tests')).closest('[data-queued]') as HTMLElement
  fireEvent.click(within(queued).getByRole('button', { name: 'Start now in a new session' }))
  expect(onBranch).toHaveBeenCalledWith('s1', 'q1')
  fireEvent.click(within(queued).getByRole('button', { name: 'Remove from queue' }))
  expect(api.del).toHaveBeenCalledWith('/v1/sessions/s1/queue/q1')
  emit('agents:queue', { sessionId: 's1', queue: [] })
  await waitFor(() => expect(screen.queryByText('then the tests')).toBeNull())
  expect(onError).not.toHaveBeenCalled()

  fireEvent.input(input, { target: { value: 'use pnpm, not npm' } })
  fireEvent.keyDown(input, { key: 'Enter', metaKey: true })
  expect(api.post).toHaveBeenCalledWith('/v1/sessions/s1/prompt', { text: 'use pnpm, not npm', now: true })
  await waitFor(() => expect(input.value).toBe(''))

  emit('agents:queue', { sessionId: 's1', queue: [{ id: 'q2', text: 'and the docs' }] })
  const later = (await screen.findByText('and the docs')).closest('[data-queued]') as HTMLElement
  fireEvent.click(within(later).getByRole('button', { name: 'Send now' }))
  expect(api.post).toHaveBeenCalledWith('/v1/sessions/s1/queue/q2/now')
  emit('agents:queue', { sessionId: 's1', queue: [{ id: 'q2', text: 'and the docs', sent: true }] })
  const sent = () => screen.getByText('and the docs').closest('[data-queued]') as HTMLElement
  await waitFor(() => expect(sent().textContent).toContain('you · sent, Claude reads it at its next step'))
  expect(within(sent()).queryAllByRole('button')).toEqual([])
})

test('an event redraws only what it changed, keeping earlier turns, unchanged tool rows and an opened tool’s output', async () => {
  const { api, emit } = fakeApi()
  const record = (seq: number, event: AgentEvent): AgentEventRecord => ({ sessionId: 's1', seq, at: seq * 1000, event })
  api.get.mockResolvedValueOnce([
    record(1, { type: 'user_message', text: 'first ask' }),
    record(2, { type: 'assistant_message', text: 'Earlier answer.' }),
    record(3, { type: 'turn_completed', stopReason: 'end_turn' }),
    record(4, { type: 'user_message', text: 'second ask' }),
    record(5, { type: 'tool', tool: { id: 't1', title: 'Read a', kind: 'read', status: 'completed', output: 'contents of a' } }),
    record(6, { type: 'tool', tool: { id: 't2', title: 'Read b', kind: 'read', status: 'running' } }),
  ])
  const transcripts = createTranscripts(api)
  render(() => (
    <Transcript api={api} session={session('s1', 'running')} root="/w" records={transcripts.records('s1')} onAnswer={() => {}} onPeek={() => {}} onOpenUrl={() => {}} />
  ))
  const earlier = await screen.findByText('Earlier answer.')
  const first = screen.getByTitle('Read a')
  fireEvent.click(first)
  expect(screen.getByText('contents of a')).toBeTruthy()

  emit('agents:event', record(6, { type: 'tool', tool: { id: 't2', title: 'Read b', kind: 'read', status: 'completed' } }))
  emit('agents:event', record(7, { type: 'assistant_message', text: 'Both read.' }))
  await screen.findByText('Both read.')

  expect(screen.getByTitle('Read b').dataset.status).toBe('completed')
  expect(screen.getByText('Earlier answer.')).toBe(earlier)
  expect(screen.getByTitle('Read a')).toBe(first)
  expect(screen.getByText('contents of a')).toBeTruthy()
})

const MODELS = [
  { id: 'default', name: 'Default (recommended)', description: 'Opus · Best for everyday tasks' },
  { id: 'opus', name: 'Opus', description: 'For complex work' },
  { id: 'haiku', name: 'Haiku' },
]

const EFFORTS = ['default', 'low', 'medium', 'high', 'Xhigh'].map((id) => ({ id: id.toLowerCase(), name: id[0]!.toUpperCase() + id.slice(1) }))

const MODES = [
  { id: 'default', name: 'Default', description: 'Standard behavior, prompts for dangerous operations' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'plan', name: 'Plan Mode' },
  { id: 'bypassPermissions', name: 'Bypass Permissions' },
]

test('the mode steps to the next one on click and back on shift-click, and goes to Claude once picking stops', async () => {
  vi.useFakeTimers()
  try {
    const onSetting = vi.fn().mockResolvedValue(true)
    render(() => <Composer placeholder="x" running={false} mode="acceptEdits" modes={MODES} onSetting={onSetting} onSend={vi.fn()} onInterrupt={() => {}} />)
    const pill = screen.getByRole('button', { name: 'Mode: Accept edits' })
    expect(pill.title).toBe('Mode: Accept edits. Click for Plan, shift-click for Default.')
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.click(pill)
    expect(pill.getAttribute('aria-label')).toBe('Mode: Plan')
    fireEvent.click(pill, { shiftKey: true })
    fireEvent.click(pill, { shiftKey: true })
    expect(pill.getAttribute('aria-label')).toBe('Mode: Default')
    expect(onSetting).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    expect(onSetting).toHaveBeenCalledExactlyOnceWith('mode', 'default')
  } finally {
    vi.useRealTimers()
  }
})

test('stepping past Bypass permissions never applies it', async () => {
  vi.useFakeTimers()
  try {
    const onSetting = vi.fn().mockResolvedValue(true)
    render(() => <Composer placeholder="x" running={false} mode="plan" modes={MODES} onSetting={onSetting} onSend={vi.fn()} onInterrupt={() => {}} />)
    const pill = screen.getByRole('button', { name: 'Mode: Plan' })
    fireEvent.click(pill)
    expect(pill.hasAttribute('data-danger')).toBe(true)
    expect(screen.getByRole('alert')).toBeTruthy()
    await vi.advanceTimersByTimeAsync(SETTLE_MS / 2)
    fireEvent.click(pill)
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    expect(onSetting.mock.calls).toEqual([['mode', 'default']])
  } finally {
    vi.useRealTimers()
  }
})

test('a setting picked just before sending reaches Claude before the message does', async () => {
  const order: string[] = []
  const onSetting = vi.fn(async (key: string, value: string) => {
    order.push(`${key} ${value}`)
    return true
  })
  const onSend = vi.fn(async (text: string) => {
    order.push(`send ${text}`)
    return true
  })
  render(() => <Composer placeholder="x" running={false} effort="low" efforts={EFFORTS} onSetting={onSetting} onSend={onSend} onInterrupt={() => {}} />)
  fireEvent.click(screen.getByRole('button', { name: 'Effort: low' }))
  fireEvent.input(screen.getByLabelText('Prompt'), { target: { value: 'go' } })
  fireEvent.keyDown(screen.getByLabelText('Prompt'), { key: 'Enter' })
  await waitFor(() => expect(order).toEqual(['effort medium', 'send go']))
})

test('the model is picked from a menu above its pill', async () => {
  const onSetting = vi.fn().mockResolvedValue(true)
  render(() => <Composer placeholder="x" running={false} model="default" models={MODELS} onSetting={onSetting} onSend={vi.fn()} onInterrupt={() => {}} />)
  const pill = screen.getByRole('button', { name: 'Model: Default' })
  expect(pill.title).toBe('Opus · Best for everyday tasks')
  fireEvent.click(pill)
  expect(pill.getAttribute('aria-expanded')).toBe('true')
  const items = screen.getAllByRole('menuitemradio')
  expect(items.map((i) => i.textContent)).toEqual(['Default (recommended)', 'Opus', 'Haiku'])
  expect(items[0]!.getAttribute('aria-checked')).toBe('true')

  fireEvent.click(items[2]!)
  expect(screen.queryByRole('menu')).toBeNull()
  expect(pill.getAttribute('aria-label')).toBe('Model: Haiku')

  fireEvent.click(pill)
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  fireEvent.click(pill)
  fireEvent.mouseDown(document.body)
  expect(screen.queryByRole('menu')).toBeNull()
  await waitFor(() => expect(onSetting).toHaveBeenCalledExactlyOnceWith('model', 'haiku'))
})

test('a setting Claude refuses goes back to what Claude runs with', async () => {
  vi.useFakeTimers()
  try {
    const onSetting = vi.fn().mockResolvedValue(false)
    render(() => <Composer placeholder="x" running={false} effort="low" efforts={EFFORTS} onSetting={onSetting} onSend={vi.fn()} onInterrupt={() => {}} />)
    const pill = screen.getByRole('button', { name: 'Effort: low' })
    fireEvent.click(pill)
    expect(pill.getAttribute('aria-label')).toBe('Effort: medium')
    await vi.advanceTimersByTimeAsync(SETTLE_MS)
    expect(pill.getAttribute('aria-label')).toBe('Effort: low')
  } finally {
    vi.useRealTimers()
  }
})

test('bypassing permissions warns in one line', () => {
  render(() => <Composer placeholder="x" running={false} mode="bypassPermissions" modes={MODES} onSetting={vi.fn()} onSend={vi.fn()} onInterrupt={() => {}} />)
  expect(screen.getByRole('alert').textContent).toMatch(/^Bypass permissions: Claude runs commands and edits files without asking\.$/)
  expect(screen.getByRole('button', { name: 'Mode: Bypass permissions' }).hasAttribute('data-danger')).toBe(true)
})

test('a session whose settings can’t change shows them read-only, and settings Claude hasn’t reported don’t show', () => {
  render(() => <Composer placeholder="x" running={false} mode="default" modes={MODES} model="opus" models={MODELS} effort="low" efforts={EFFORTS} onSend={vi.fn()} onInterrupt={() => {}} />)
  for (const name of ['Mode: Default', 'Model: Opus', 'Effort: low']) {
    const pill = screen.getByRole('button', { name }) as HTMLButtonElement
    expect(pill.disabled).toBe(true)
    expect(pill.title).toBe(STEP_SETTINGS_FIXED)
  }
  cleanup()

  render(() => <Composer placeholder="x" running={false} model="haiku" models={MODELS} onSend={vi.fn()} onInterrupt={() => {}} />)
  expect(screen.queryByRole('button', { name: /^Mode:/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /^Effort:/ })).toBeNull()
  expect(screen.getByRole('button', { name: 'Model: Haiku' })).toBeTruthy()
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

test("a tab's menu renames, forks or closes its session, and Fork waits while Claude works", () => {
  const onFork = vi.fn()
  const onClose = vi.fn()
  const base = { worktreeId: 'w', harness: 'claude' as const, order: 0, createdAt: 0, closedAt: null }
  const sessions: Session[] = [
    { ...base, id: 's1', title: 'Fix the checkout flow', acpSessionId: 'acp-1', state: 'idle' },
    { ...base, id: 's2', title: 'Tidy the tests', acpSessionId: 'acp-2', state: 'running' },
  ]
  render(() => <SessionTabs sessions={sessions} activeId="s1" onSelect={() => {}} onNew={() => {}} onClose={onClose} onRename={() => {}} onFork={onFork} />)
  const [first, second] = screen.getAllByRole('tab')

  fireEvent.contextMenu(first!)
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Rename', 'Fork', 'Close'])
  fireEvent.click(screen.getByRole('menuitem', { name: 'Fork' }))
  expect(onFork).toHaveBeenCalledWith('s1')

  fireEvent.contextMenu(second!)
  expect((screen.getByRole('menuitem', { name: 'Fork' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Close' }))
  expect(onClose).toHaveBeenCalledWith('s2')

  fireEvent.contextMenu(first!)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
  expect(screen.getByLabelText('Session title')).toBeTruthy()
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
  expect(onSend).toHaveBeenCalledWith('/tdd', [])
})

test('clicking a command completes it', () => {
  const { input, type } = composer()
  type('/')
  fireEvent.mouseDown(screen.getByText('/tdd'))
  expect(input.value).toBe('/tdd ')
})

test('the mode goes back to the session’s when changing it fails', async () => {
  const { api } = fakeApi()
  api.put.mockRejectedValueOnce(new Error('Claude doesn’t offer that permission mode in this session.'))
  const onError = vi.fn()
  const transcripts = createTranscripts(api)
  const drafts = createDrafts()
  const sessions = [{ ...session('s1', 'idle'), mode: 'acceptEdits', modes: MODES }]
  render(() => (
    <AgentView
      api={api}
      transcripts={transcripts}
      drafts={drafts}
      worktreeId="w"
      worktreeName="main"
      worktreePath="/w"
      sessions={sessions}
      activeId="s1"
      onSelect={() => {}}
      onNew={() => {}}
      onClose={() => {}}
      onError={onError}
      peek={noPeek}
      onOpenUrl={() => {}}
    />
  ))
  const pill = screen.getByRole('button', { name: 'Mode: Accept edits' })

  fireEvent.click(pill)
  expect(pill.getAttribute('aria-label')).toBe('Mode: Plan')
  await waitFor(() => expect(api.put).toHaveBeenCalledWith('/v1/sessions/s1/mode', { mode: 'plan' }))
  await waitFor(() => expect(onError).toHaveBeenCalled())
  expect(pill.getAttribute('aria-label')).toBe('Mode: Accept edits')
})

test('the model and effort go to the session’s own routes', async () => {
  const { api } = fakeApi()
  const sessions = [{ ...session('s1', 'idle'), model: 'default', models: MODELS, effort: 'low', efforts: EFFORTS }]
  const transcripts = createTranscripts(api)
  const drafts = createDrafts()
  render(() => (
    <AgentView
      api={api}
      transcripts={transcripts}
      drafts={drafts}
      worktreeId="w"
      worktreeName="main"
      worktreePath="/w"
      sessions={sessions}
      activeId="s1"
      onSelect={() => {}}
      onNew={() => {}}
      onClose={() => {}}
      onError={() => {}}
      peek={noPeek}
      onOpenUrl={() => {}}
    />
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Model: Default' }))
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Opus' }))
  fireEvent.click(screen.getByRole('button', { name: 'Effort: low' }))
  await waitFor(() => expect(api.put).toHaveBeenCalledWith('/v1/sessions/s1/model', { model: 'opus' }))
  await waitFor(() => expect(api.put).toHaveBeenCalledWith('/v1/sessions/s1/effort', { effort: 'medium' }))
})

test('queued prompts are read again when the events socket comes back, so ones a restarted service never had go', async () => {
  const { api, emit } = fakeApi()
  api.get.mockImplementation(async (path) => (path === '/v1/sessions/s1/queue' ? [{ id: 'q1', text: 'then the tests' }] : []))
  const transcripts = createTranscripts(api)
  transcripts.queued('s1')
  await waitFor(() => expect(transcripts.queued('s1')).toEqual([{ id: 'q1', text: 'then the tests' }]))

  api.get.mockImplementation(async () => [])
  emit('socket:reconnected', null)
  await waitFor(() => expect(transcripts.queued('s1')).toEqual([]))
  transcripts.dispose()
})

function firstMessage(onStart: () => Promise<string>) {
  const { api } = fakeApi()
  const onError = vi.fn()
  const drafts = createDrafts()
  const transcripts = createTranscripts(api)
  render(() => (
    <AgentView
      api={api} transcripts={transcripts} drafts={drafts} worktreeId="w" worktreeName="main" worktreePath="/w"
      sessions={[]} activeId={null} onSelect={() => {}} onNew={() => {}} onStart={onStart} onClose={() => {}}
      onError={onError} peek={noPeek} onOpenUrl={() => {}}
    />
  ))
  return { api, onError, drafts, input: screen.getByLabelText('Prompt') as HTMLTextAreaElement }
}

test('with no session open, the prompt box is ready and focused, and the first message starts a session and goes to it', async () => {
  const onStart = vi.fn(async () => 's9')
  const { api, input } = firstMessage(onStart)
  expect(screen.queryByText('new')).toBeNull()
  await waitFor(() => expect(document.activeElement).toBe(input))
  expect(onStart).not.toHaveBeenCalled()

  fireEvent.input(input, { target: { value: 'fix the header' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/v1/sessions/s9/prompt', { text: 'fix the header' }))
  expect(onStart).toHaveBeenCalledOnce()
  await waitFor(() => expect(input.value).toBe(''))
})

test('a first message whose session won’t start keeps its text and says why', async () => {
  const { onError, input } = firstMessage(async () => { throw new Error('Claude is not installed') })
  fireEvent.input(input, { target: { value: 'fix the header' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(onError).toHaveBeenCalledWith(new Error('Claude is not installed')))
  expect(input.value).toBe('fix the header')
})

test('the remote pill shares the session through Remote Control, links to it on claude.ai, and stops sharing it', async () => {
  const { api } = fakeApi()
  const onOpenUrl = vi.fn()
  const remote = (state: string): Session => ({ ...session('s1', 'idle'), remote: { url: 'https://claude.ai/code/session_1', state } })
  const [sessions, setSessions] = createSignal<Session[]>([session('s1', 'idle'), { ...session('s2', 'idle'), origin: { kind: 'workflow', runId: 'r1', stepId: 'a' } as Session['origin'] }])
  const [active, setActive] = createSignal('s1')
  const transcripts = createTranscripts(api)
  const drafts = createDrafts()
  render(() => (
    <AgentView
      api={api}
      transcripts={transcripts}
      drafts={drafts}
      worktreeId="w"
      worktreeName="main"
      worktreePath="/w"
      sessions={sessions()}
      activeId={active()}
      onSelect={() => {}}
      onNew={() => {}}
      onClose={() => {}}
      onError={vi.fn()}
      peek={noPeek}
      onOpenUrl={onOpenUrl}
    />
  ))
  const pill = () => screen.getByRole('button', { name: 'remote' })
  expect(pill().getAttribute('aria-pressed')).toBe('false')
  expect(pill().title).toBe('Remote Control: carry on this session from claude.ai or the Claude app')
  expect(screen.queryByRole('button', { name: 'Open on claude.ai' })).toBeNull()

  fireEvent.click(pill())
  await waitFor(() => expect(api.put).toHaveBeenCalledWith('/v1/sessions/s1/remote', { enabled: true }))
  setSessions([remote('ready'), sessions()[1]!])
  await waitFor(() => expect(pill().getAttribute('aria-pressed')).toBe('true'))
  expect(pill().title).toBe('Remote Control is ready. Click to stop sharing.')
  setSessions([remote('connected'), sessions()[1]!])
  expect(pill().title).toBe('Shared to claude.ai. Click to stop sharing.')
  fireEvent.click(screen.getByRole('button', { name: 'Open on claude.ai' }))
  expect(onOpenUrl).toHaveBeenCalledWith('https://claude.ai/code/session_1')

  fireEvent.click(pill())
  await waitFor(() => expect(api.put).toHaveBeenCalledWith('/v1/sessions/s1/remote', { enabled: false }))

  setActive('s2')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'remote' })).toBeNull())
})

test('branch starts what’s written in a new session carrying on from this one, once there’s a conversation to branch from', async () => {
  const { api } = fakeApi()
  const conversation: AgentEventRecord[] = [{ sessionId: 's1', seq: 1, at: 0, event: { type: 'user_message', text: 'echo one' } }]
  api.get.mockImplementation(async (path: string) => (path === '/v1/sessions/s1/events' ? conversation : []))
  const onBranchPrompt = vi.fn().mockRejectedValueOnce(new Error('Claude is busy')).mockResolvedValue(undefined)
  const onError = vi.fn()
  const [active, setActive] = createSignal('s1')
  const transcripts = createTranscripts(api)
  const drafts = createDrafts()
  render(() => (
    <AgentView
      api={api}
      transcripts={transcripts}
      drafts={drafts}
      worktreeId="w"
      worktreeName="main"
      worktreePath="/w"
      sessions={[session('s1', 'running'), session('s2', 'idle')]}
      activeId={active()}
      onSelect={() => {}}
      onNew={() => {}}
      onClose={() => {}}
      onBranchPrompt={onBranchPrompt}
      onError={onError}
      peek={noPeek}
      onOpenUrl={() => {}}
    />
  ))
  const branch = await screen.findByRole('button', { name: 'branch' })
  expect(branch.title).toBe('Open a new session that carries on from this one')
  const input = screen.getByLabelText('Prompt') as HTMLTextAreaElement
  fireEvent.input(input, { target: { value: 'try it the other way' } })
  expect(branch.title).toBe('Send this to a new session that carries on from this one')

  fireEvent.click(branch)
  await waitFor(() => expect(onError).toHaveBeenCalledWith(new Error('Claude is busy')))
  expect(input.value).toBe('try it the other way')
  fireEvent.click(branch)
  await waitFor(() => expect(input.value).toBe(''))
  expect(onBranchPrompt.mock.calls).toEqual([['s1', 'try it the other way', []], ['s1', 'try it the other way', []]])

  fireEvent.click(branch)
  await waitFor(() => expect(onBranchPrompt).toHaveBeenLastCalledWith('s1', '', []))

  setActive('s2')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'branch' })).toBeNull())
})
