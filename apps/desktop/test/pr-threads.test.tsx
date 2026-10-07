import { cleanup, fireEvent, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Thread } from '@gouda/plugin-github/contract.ts'
import { filesRoute, mountShell, openPr, PR_PATH, prFile, pullDetail } from './pr-support.tsx'

const scrolled: Element[] = []
beforeEach(() => {
  localStorage.clear()
  scrolled.length = 0
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this) })
})
afterEach(cleanup)

const patch = ['@@ -1,6 +1,6 @@', ' one', ' two', ' three', '-four', '+FOUR', ' five', ' six'].join('\n')
const thread = (id: string, line: number, extra: Partial<Thread> = {}): Thread => ({
  threadId: id, path: 'src/a.ts', line, side: 'RIGHT', resolved: false,
  comments: [{ id: `${id}_c`, databaseId: Number(id.replace(/\D/g, '')) || 1, author: 'bo', body: `<p>About ${id}</p>`, createdAt: Date.UTC(2026, 9, 2) }],
  ...extra,
})

async function mount(threads: Thread[], pull: Record<string, unknown> = {}) {
  return openPr({ ...filesRoute([prFile('src/a.ts', { patch })]), [PR_PATH]: pullDetail({ threads, pull }) })
}

const diff = () => document.querySelector('.pr-diff') as HTMLElement
const line = (text: string) => [...diff().querySelectorAll('.diff-line')].find((l) => l.querySelector('.diff-text')!.textContent!.slice(1) === text) as HTMLElement

test('threads sit at their line and side, resolved ones folded, and threads off the diff left out', async () => {
  await mount([thread('T1', 4), thread('T2', 2, { resolved: true }), thread('T3', 40), thread('T4', 4, { side: 'LEFT' })])
  await waitFor(() => expect(within(diff()).getAllByText('Unresolved')).toHaveLength(2))
  const open = within(diff()).getAllByLabelText('Thread on line 4')
  expect(open.map((t) => t.previousElementSibling?.querySelector('.diff-text')?.textContent)).toEqual(['-four', '+FOUR'])
  expect(within(open[0]!).getByText('About T4')).toBeTruthy()
  expect(within(open[1]!).getByText('About T1')).toBeTruthy()
  const folded = within(diff()).getByLabelText('Thread on line 2')
  expect(within(folded).getByText('Resolved')).toBeTruthy()
  expect(within(folded).queryByText('About T2')).toBeNull()
  fireEvent.click(within(folded).getByText('Show'))
  expect(within(folded).getByText('About T2')).toBeTruthy()
  expect(within(diff()).queryByText('About T3')).toBeNull()
})

test('resolving flips at once and tells GitHub', async () => {
  const fake = await mount([thread('T1', 4)])
  const card = await within(diff()).findByLabelText('Thread on line 4')
  fireEvent.click(within(card).getByText('Resolve'))
  expect(within(card).getByText('Resolved')).toBeTruthy()
  expect(within(card).getByText('Unresolve')).toBeTruthy()
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/threads/T1/resolve`, body: { resolved: true } }))
})

test('a reply posts to the thread, and an unsent one is kept per thread', async () => {
  const fake = await mount([thread('T7', 4)])
  const card = await within(diff()).findByLabelText('Thread on line 4')
  fireEvent.input(within(card).getByLabelText('Reply'), { target: { value: 'Will do' } })
  fireEvent.click(within(card).getByText('Reply', { selector: 'button' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/review-comments/7/replies`, body: { body: 'Will do' } }))
  await waitFor(() => expect((within(card).getByLabelText('Reply') as HTMLTextAreaElement).value).toBe(''))
  fireEvent.input(within(card).getByLabelText('Reply'), { target: { value: 'Draft reply' } })
  cleanup()
  mountShell({ ...filesRoute([prFile('src/a.ts', { patch })]), [PR_PATH]: pullDetail({ threads: [thread('T7', 4)] }) }, { tool: 'pr' })
  const again = await waitFor(() => within(document.querySelector('.pr-diff') as HTMLElement).getByLabelText('Thread on line 4'))
  expect((within(again).getByLabelText('Reply') as HTMLTextAreaElement).value).toBe('Draft reply')
})

test('any line takes a new comment on its side', async () => {
  const fake = await mount([])
  await waitFor(() => expect(line('four')).toBeTruthy())
  fireEvent.click(within(line('four')).getByLabelText('Comment on this line'))
  const box = await within(diff()).findByLabelText('Comment on this line…')
  fireEvent.input(box, { target: { value: 'Why remove this?' } })
  fireEvent.click(within(diff()).getByText('Comment', { selector: 'button' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/review-comments`, body: { body: 'Why remove this?', path: 'src/a.ts', line: 4, side: 'LEFT' } }))
  await waitFor(() => expect(within(diff()).queryByLabelText('Comment on this line…')).toBeNull())

  fireEvent.click(within(line('six')).getByLabelText('Comment on this line'))
  fireEvent.click(within(diff()).getByText('Cancel'))
  expect(within(diff()).queryByLabelText('Comment on this line…')).toBeNull()
})

test("without the head commit lines can't take comments", async () => {
  await mount([], { headSha: null })
  await waitFor(() => expect(line('four')).toBeTruthy())
  expect(within(diff()).queryAllByLabelText('Comment on this line')).toHaveLength(0)
})

test('file threads in the conversation show a snippet and open the diff at their line', async () => {
  await mount([thread('T1', 4), thread('T9', 40)])
  const cards = () => [...document.querySelectorAll('.pr-turn')] as HTMLElement[]
  await waitFor(() => expect(cards()[0]!.querySelector('.pr-snippet')).not.toBeNull())
  expect(cards()[0]!.querySelector('.pr-snippet')!.textContent).toBe([
    '    1     1   one',
    '    2     2   two',
    '    3     3   three',
    '    4       − four',
    '          4 + FOUR',
  ].join('\n'))
  expect(within(cards()[1]!).getByText('Snippet unavailable.')).toBeTruthy()
  fireEvent.click(within(cards()[0]!).getByText('a.ts, line 4'))
  await waitFor(() => expect(scrolled).toContain(line('FOUR')))
})
