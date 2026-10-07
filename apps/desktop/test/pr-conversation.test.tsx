import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { mountShell, openPr, PR_PATH, pullDetail, section } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
})

const day = (n: number) => Date.UTC(2026, 9, n)
const conversation = pullDetail({
  comments: [{ id: 'IC_1', author: 'ana', body: '<p>Second</p>', createdAt: day(2) }],
  reviews: [
    { id: 'R_1', author: 'bo', state: 'APPROVED', body: null, submittedAt: day(3) },
    { id: 'R_2', author: 'cy', state: 'CHANGES_REQUESTED', body: '<p>Not yet</p>', submittedAt: day(4) },
    { id: 'R_3', author: 'dee', state: 'COMMENTED', body: '', submittedAt: day(5) },
  ],
  commits: [{ sha: 'abcdef1234567', message: 'Start widgets', author: 'Ana', authorLogin: 'ana', committedAt: day(1) }],
  threads: [{ threadId: 'T_1', path: 'src/widgets/a.ts', line: 12, side: 'RIGHT', resolved: true, comments: [{ id: 'TC_1', databaseId: 1, author: 'bo', body: '<p>Rename this</p>', createdAt: day(6) }] }],
})

const turns = () => [...document.querySelectorAll('.pr-turn')] as HTMLElement[]

test('the timeline runs oldest first: commits, comments, reviews and file threads', async () => {
  await openPr({ [PR_PATH]: conversation })
  expect(turns().map((t) => t.dataset.key)).toEqual(['commit:abcdef1234567', 'comment:IC_1', 'review:R_1', 'review:R_2', 'thread:T_1'])
  const [commit, comment, approved, changes, thread] = turns()
  expect(commit!.textContent).toContain('abcdef1')
  expect(commit!.textContent).toContain('Start widgets')
  expect(comment!.textContent).toContain('anacommented')
  expect(comment!.textContent).toContain('Second')
  expect(approved!.querySelector('.pr-card')!.getAttribute('data-stripe')).toBe('ok')
  expect(approved!.textContent).toContain('boapproved')
  expect(changes!.querySelector('.pr-card')!.getAttribute('data-stripe')).toBe('danger')
  expect(changes!.textContent).toContain('cyrequested changes')
  expect(within(thread!).getByText('Resolved')).toBeTruthy()
  const link = within(thread!).getByText('a.ts, line 12')
  expect(link.title).toBe('src/widgets/a.ts')
  expect(section('Conversation')!.querySelector('.g-fold-count')!.textContent).toBe('5')
})

test('an empty conversation says so', async () => {
  await openPr()
  expect(within(section('Conversation')!).getByText('No comments or commits.')).toBeTruthy()
})

test('entries keep their elements when the pull is re-read', async () => {
  const fake = await openPr({ [PR_PATH]: conversation })
  const before = turns().find((t) => t.dataset.key === 'comment:IC_1')
  fake.routes[PR_PATH] = { ...conversation, comments: [{ id: 'IC_0', author: 'zed', body: '<p>Earliest</p>', createdAt: day(1) - 1 }, ...conversation.comments] }
  fake.emit('github:pr-synced', { repo: 'acme/widgets', number: 7, headSha: 'abc123' })
  await waitFor(() => expect(turns()[0]!.dataset.key).toBe('comment:IC_0'))
  expect(turns().find((t) => t.dataset.key === 'comment:IC_1')).toBe(before)
})

test('bodies render only once they come near the screen', async () => {
  const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = []
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) { observers.push(callback) }
    observe() {}
    disconnect() {}
  }
  await openPr({ [PR_PATH]: conversation })
  const comment = turns().find((t) => t.dataset.key === 'comment:IC_1')!
  expect(comment.textContent).toContain('Shown when you scroll to it.')
  observers.forEach((notify) => notify([{ isIntersecting: true }]))
  await waitFor(() => expect(comment.textContent).toContain('Second'))
})

test('⌘⏎ posts a comment and clears the box', async () => {
  const fake = await openPr()
  const box = screen.getByLabelText('Leave a comment…') as HTMLTextAreaElement
  fireEvent.input(box, { target: { value: 'Nice work' } })
  fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/comments`, body: { body: 'Nice work' } }))
  await waitFor(() => expect(box.value).toBe(''))
})

test('a review can approve without a body, but commenting and requesting changes need one', async () => {
  const fake = await openPr()
  const box = screen.getByLabelText('Leave a review comment…') as HTMLTextAreaElement
  const composer = box.closest('.pr-composer') as HTMLElement
  const button = (name: string) => within(composer).getByText(name) as HTMLButtonElement
  expect(button('Request changes').disabled).toBe(true)
  expect(button('Comment').disabled).toBe(true)
  fireEvent.click(button('Approve'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/reviews`, body: { event: 'APPROVE', body: '' } }))
  await waitFor(() => expect(button('Approve').disabled).toBe(false))
  fireEvent.input(box, { target: { value: 'Please rename' } })
  fireEvent.click(button('Request changes'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/reviews`, body: { event: 'REQUEST_CHANGES', body: 'Please rename' } }))
  await waitFor(() => expect(box.value).toBe(''))
  await waitFor(() => expect(button('Approve').disabled).toBe(false))
  fireEvent.input(box, { target: { value: 'Just a note' } })
  fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/reviews`, body: { event: 'COMMENT', body: 'Just a note' } }))
})

test('unsent comment and review drafts survive switching worktrees and a remount', async () => {
  await openPr()
  fireEvent.input(screen.getByLabelText('Leave a comment…'), { target: { value: 'half a thought' } })
  fireEvent.input(screen.getByLabelText('Leave a review comment…'), { target: { value: 'half a review' } })
  const row = (name: string) => screen.getAllByRole('button').find((b) => b.classList.contains('wt-row') && b.querySelector('.wt-name')?.textContent === name)!
  fireEvent.click(row('lonely'))
  await waitFor(() => expect(screen.queryByLabelText('Leave a comment…')).toBeNull())
  fireEvent.click(row('feature'))
  expect(((await screen.findByLabelText('Leave a comment…')) as HTMLTextAreaElement).value).toBe('half a thought')
  cleanup()
  mountShell({}, { tool: 'pr' })
  expect(((await screen.findByLabelText('Leave a review comment…')) as HTMLTextAreaElement).value).toBe('half a review')
})
