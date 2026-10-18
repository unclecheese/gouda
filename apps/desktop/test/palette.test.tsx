import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Command, SearchCommand, SearchItem } from '@gouda/ui/palette/commands.ts'
import { SEARCH_DEBOUNCE_MS } from '@gouda/ui/palette/search.ts'
import { useApp, type ShellContext } from '../src/state/app.tsx'
import { mountShell, worktree } from './editor-support.tsx'

const menu = vi.hoisted(() => ({ handler: null as ((event: { payload: string }) => void) | null }))
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (_channel: string, handler: (event: { payload: string }) => void) => {
    menu.handler = handler
    return () => {}
  },
}))

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  cleanup()
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

const ready = () => waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())

async function palette() {
  await ready()
  fireEvent.keyDown(window, { key: 'k', metaKey: true })
  return screen.findByRole('dialog', { name: 'Command palette' })
}

/** Mounts the shell with `commands` registered as a plugin would, and opens the palette from the title bar. */
async function withCommands(commands: Command<ShellContext>[], routes: Record<string, unknown> = {}) {
  const Register = () => {
    useApp().commands.register(...commands)
    return null
  }
  const fake = mountShell(routes, { inside: () => <Register /> })
  await ready()
  fireEvent.click(screen.getByTitle('Jump to…'))
  await screen.findByRole('dialog', { name: 'Command palette' })
  return fake
}

const input = () => screen.getByRole('combobox', { name: 'Command' })
const rows = () => within(screen.getByRole('listbox', { name: 'Commands' })).queryAllByRole('option')
const titles = () => rows().map((row) => row.querySelector('.g-palette-title')!.textContent)
const selected = () => rows().find((row) => row.getAttribute('aria-selected') === 'true')?.querySelector('.g-palette-title')!.textContent
const type = (text: string) => fireEvent.input(input(), { target: { value: text } })
const key = (name: string) => fireEvent.keyDown(input(), { key: name })
const closed = () => expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()
const action = (id: string, title: string, extra: Partial<Command<ShellContext>> = {}): Command<ShellContext> =>
  ({ kind: 'action', id, title, run: () => {}, ...extra }) as Command<ShellContext>

test('⌘K opens the palette at the root, each entry with its shortcut', async () => {
  mountShell({}, { app: true })
  await palette()
  expect(titles()).toEqual(expect.arrayContaining(['Open Agent', 'Open Context', 'Open Editor', 'Show GitHub', 'Show Workflows', 'Open settings', 'Project settings…', 'New session']))
  const context = rows().find((row) => row.textContent?.startsWith('Open Context'))!
  expect(context.querySelector('.g-kbd')!.textContent).toBe('⌘⇧X')
  expect(titles()).not.toContain('Open notes')
  expect(rows()[0]!.getAttribute('aria-selected')).toBe('true')
})

test('⌘K from the native menu opens the palette', async () => {
  Object.assign(window, { __TAURI_INTERNALS__: {} })
  mountShell({}, { app: true })
  await waitFor(() => expect(menu.handler).not.toBeNull())
  await ready()
  menu.handler!({ payload: 'palette' })
  expect(await screen.findByRole('dialog', { name: 'Command palette' })).toBeTruthy()
})

test('typing fuzzy-matches titles and keywords, best first', async () => {
  mountShell({}, { app: true })
  await palette()
  type('scratchpad')
  expect(titles()).toEqual(['New note…'])
  type('flows')
  expect(titles()).toEqual(['Show Workflows', 'Start workflow…', 'New workflow…', 'Edit workflow…'])
  type('preferences')
  expect(titles()).toEqual(['Open settings'])
  type('zzzz')
  expect(rows()).toEqual([])
  expect(screen.getByText('No matching commands.')).toBeTruthy()
})

test('arrows move the selection round the list, hovering moves it too, and Enter runs it', async () => {
  mountShell({}, { app: true })
  await palette()
  type('open')
  const first = selected()
  key('ArrowUp')
  expect(selected()).toBe(titles().at(-1))
  key('ArrowDown')
  expect(selected()).toBe(first)
  fireEvent.mouseMove(rows().find((row) => row.textContent?.startsWith('Open Context'))!)
  expect(selected()).toBe('Open Context')
  key('Enter')
  await waitFor(closed)
  await waitFor(() => expect(document.querySelector('.tool[aria-pressed="true"]')!.getAttribute('title')).toBe('Context'))
})

test('clicking an entry runs it: Open settings and Project settings… open their dialogs', async () => {
  mountShell({ '/v1/github/account': { connected: false } }, { app: true })
  await palette()
  fireEvent.click(rows().find((row) => row.textContent?.startsWith('Open settings'))!)
  await waitFor(closed)
  expect(await screen.findByRole('dialog', { name: 'Settings' })).toBeTruthy()
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Settings' })).getByTitle('Close'))
  await palette()
  type('project settings')
  key('Enter')
  expect(await screen.findByRole('dialog', { name: 'Project settings' })).toBeTruthy()
})

test('New session starts a session in the worktree', async () => {
  const fake = mountShell({ 'POST /v1/worktrees/w1/sessions': { id: 's1', worktreeId: 'w1', title: 'one', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null }, '/v1/sessions/s1/events': [] }, { app: true })
  await palette()
  type('new session')
  expect(selected()).toBe('New session')
  expect(rows()[0]!.querySelector('.g-kbd')!.textContent).toBe('⌘T')
  key('Enter')
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/w1/sessions', body: undefined }))
  await waitFor(closed)
})

test('entries whose when is false are hidden: no New session for an archived worktree, no pull request without one', async () => {
  mountShell({ '/v1/worktrees': [{ ...worktree, archivedAt: 1 }] }, { app: true })
  await palette()
  expect(titles()).not.toContain('New session')
  expect(titles()).not.toContain('Open pull request')
  expect(titles()).toContain('Open Context')
})

test('Escape closes the palette at the root', async () => {
  mountShell({}, { app: true })
  await palette()
  key('Escape')
  closed()
})

test('shortcuts are ignored while the palette is open', async () => {
  const fake = mountShell({}, { app: true })
  await palette()
  fireEvent.keyDown(window, { key: 't', metaKey: true })
  fireEvent.keyDown(window, { key: ',', metaKey: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([])
  expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull()
})

test('a group opens a frame of its commands, and Escape steps back to the root before closing', async () => {
  const picked: string[] = []
  await withCommands([
    { kind: 'group', id: 'colour', title: 'Pick colour…' },
    action('colour.red', 'Red', { parentId: 'colour', run: () => void picked.push('red') }),
    action('colour.blue', 'Blue', { parentId: 'colour', run: () => void picked.push('blue') }),
  ])
  expect(titles()).toContain('Pick colour…')
  expect(titles()).not.toContain('Red')
  type('pick col')
  key('Enter')
  expect(titles()).toEqual(['Red', 'Blue'])
  expect(input().getAttribute('placeholder')).toBe('Pick colour…')
  expect((input() as HTMLInputElement).value).toBe('')
  key('Escape')
  expect(titles()).toContain('Pick colour…')
  expect(titles()).toContain('Open settings')
  key('Escape')
  closed()
  expect(picked).toEqual([])
})

test('a query at the root finds commands inside groups, showing the group they sit in', async () => {
  const picked: string[] = []
  await withCommands([
    { kind: 'group', id: 'colour', title: 'Pick colour…' },
    { kind: 'group', id: 'colour.warm', title: 'Warm', parentId: 'colour' },
    action('colour.vermilion', 'Vermilion', { parentId: 'colour.warm', keywords: ['orange'], run: () => void picked.push('vermilion') }),
  ])
  type('orange')
  expect(titles()).toEqual(['Vermilion'])
  expect(rows()[0]!.querySelector('.g-palette-trail')!.textContent).toBe('Pick colour… › Warm ›')
  key('Enter')
  await waitFor(closed)
  expect(picked).toEqual(['vermilion'])
})

test('when reads the selection captured at opening, and a hidden group hides what is inside it', async () => {
  await withCommands([
    action('needs-session', 'Only with a session', { when: (ctx) => ctx.session != null }),
    action('with-worktree', 'With worktree w1', { when: (ctx) => ctx.worktree?.id === 'w1' && ctx.tool === 'agent' }),
    { kind: 'group', id: 'hidden', title: 'Hidden group', when: () => false },
    action('inside-hidden', 'Tucked away', { parentId: 'hidden' }),
  ])
  expect(titles()).toContain('With worktree w1')
  expect(titles()).not.toContain('Only with a session')
  expect(titles()).not.toContain('Hidden group')
  type('tucked')
  expect(rows()).toEqual([])
})

test('an action that throws keeps the palette open with its message, and the next try clears it', async () => {
  let attempts = 0
  await withCommands([
    action('flaky', 'Flaky thing', {
      run: async () => {
        attempts++
        if (attempts === 1) throw new Error('The flaky thing failed.')
      },
    }),
  ])
  type('flaky')
  key('Enter')
  expect((await screen.findByRole('alert')).textContent).toBe('The flaky thing failed.')
  expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeTruthy()
  key('Enter')
  await waitFor(closed)
  expect(attempts).toBe(2)
})

test('a command id can only be registered once', async () => {
  let failure: unknown
  const Register = () => {
    const app = useApp()
    try {
      app.commands.register(action('mine', 'Mine'))
      app.commands.register(action('mine', 'Also mine'))
    } catch (error) {
      failure = error
    }
    return null
  }
  mountShell({}, { inside: () => <Register /> })
  await ready()
  expect(String(failure)).toContain('"mine" is already registered')
  fireEvent.click(screen.getByTitle('Jump to…'))
  await screen.findByRole('dialog', { name: 'Command palette' })
  expect(titles().filter((title) => title.startsWith('Mine') || title.startsWith('Also mine'))).toEqual(['Mine'])
})

type Asked = { text: string; signal: AbortSignal; answer(items: SearchItem[]): void; fail(error: Error): void }

/** A search whose every query waits until the test answers it. */
function deferredSearch(extra: Partial<SearchCommand<ShellContext>> = {}) {
  const asked: Asked[] = []
  const command: SearchCommand<ShellContext> = {
    kind: 'search',
    id: 'fruit',
    title: 'Find fruit…',
    placeholder: 'Fruit…',
    query: (text, _ctx, signal) =>
      new Promise((resolve, reject) => asked.push({ text, signal, answer: resolve, fail: reject })),
    select: () => {},
    ...extra,
  }
  const last = (text: string) => asked.findLast((query) => query.text === text)!
  return { command, asked, last }
}

const results = () => within(screen.getByRole('listbox', { name: 'Results' })).queryAllByRole('option')
const resultTitles = () => results().map((row) => row.querySelector('.g-palette-title')!.textContent)

async function openSearch(search: ReturnType<typeof deferredSearch>) {
  await withCommands([search.command])
  type('fruit')
  key('Enter')
  expect(input().getAttribute('placeholder')).toBe('Fruit…')
  await waitFor(() => expect(search.asked.map((query) => query.text)).toEqual(['']))
}

test('a search frame asks at once as it opens, then once typing pauses, aborting the query it replaces', async () => {
  const search = deferredSearch()
  await openSearch(search)
  expect(screen.getByText('Searching…')).toBeTruthy()
  search.last('').answer([{ id: 'apple', title: 'Apple', subtitle: 'crisp', badge: 'ripe' }])
  await waitFor(() => expect(resultTitles()).toEqual(['Apple']))
  expect(results()[0]!.querySelector('.g-palette-hint')!.textContent).toBe('crisp')
  expect(results()[0]!.querySelector('.g-badge')!.textContent).toBe('ripe')
  type('b')
  type('ba')
  type('ban')
  await waitFor(() => expect(search.asked.map((query) => query.text)).toEqual(['', 'ban']))
  await new Promise((resolve) => setTimeout(resolve, SEARCH_DEBOUNCE_MS + 50))
  expect(search.asked).toHaveLength(2)
  type('bana')
  await waitFor(() => expect(search.asked).toHaveLength(3))
  expect(search.last('ban').signal.aborted).toBe(true)
  expect(search.last('bana').signal.aborted).toBe(false)
})

test('a search frame never shows an answer to an older query that arrives late', async () => {
  const search = deferredSearch()
  await openSearch(search)
  type('old')
  await waitFor(() => expect(search.asked.map((query) => query.text)).toContain('old'))
  type('new')
  await waitFor(() => expect(search.asked.map((query) => query.text)).toContain('new'))
  search.last('new').answer([{ id: 'n', title: 'Newer' }])
  await waitFor(() => expect(resultTitles()).toEqual(['Newer']))
  search.last('old').answer([{ id: 'o', title: 'Older' }])
  search.last('').answer([{ id: 'e', title: 'Everything' }])
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(resultTitles()).toEqual(['Newer'])
})

test('a failed query says why, and Escape leaves the frame for the root', async () => {
  const search = deferredSearch()
  await openSearch(search)
  search.last('').fail(new Error('The fruit bowl is empty.'))
  expect((await screen.findByRole('alert')).textContent).toBe('The fruit bowl is empty.')
  key('Escape')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(titles()).toContain('Find fruit…')
})

test('picking a result runs select with the context and closes, and a select that throws keeps the frame open with its message', async () => {
  const picked: string[] = []
  const search = deferredSearch({
    select: (item, ctx) => {
      if (item.id === 'bad') throw new Error('That one is bruised.')
      picked.push(`${item.id}@${ctx.worktree!.id}`)
    },
  })
  await openSearch(search)
  search.last('').answer([{ id: 'bad', title: 'Bruised pear' }, { id: 'good', title: 'Fresh plum' }])
  await waitFor(() => expect(resultTitles()).toEqual(['Bruised pear', 'Fresh plum']))
  key('Enter')
  expect((await screen.findByRole('alert')).textContent).toBe('That one is bruised.')
  fireEvent.mouseMove(results()[1]!)
  fireEvent.click(results()[1]!)
  await waitFor(closed)
  expect(picked).toEqual(['good@w1'])
})

test('a frame with no answers says so', async () => {
  const search = deferredSearch()
  await openSearch(search)
  search.last('').answer([])
  expect(await screen.findByText('No matches.')).toBeTruthy()
})
