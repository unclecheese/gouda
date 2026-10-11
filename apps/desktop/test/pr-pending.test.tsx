import { cleanup, fireEvent, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { PendingComment } from '@gouda/plugin-github/contract.ts'
import { filesRoute, openPr, PR_PATH, prFile, pullDetail, section } from './pr-support.tsx'

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

const PENDING = `${PR_PATH}/pending-comments`
const patch = ['@@ -1,6 +1,6 @@', ' one', ' two', ' three', '-four', '+FOUR', ' five', ' six'].join('\n')
const held = (id: number, line: number, body: string, extra: Partial<PendingComment> = {}): PendingComment => ({
  id, path: 'src/a.ts', line, side: 'RIGHT', startLine: null, startSide: null, body, createdAt: Date.UTC(2026, 9, 2), ...extra,
})

async function mount(pending: PendingComment[] = [], routes: Record<string, unknown> = {}) {
  return openPr({ ...filesRoute([prFile('src/a.ts', { patch })]), [PENDING]: pending, ...routes })
}

const diff = () => document.querySelector('.pr-diff') as HTMLElement
const line = (text: string) => [...diff().querySelectorAll('.diff-line')].find((l) => l.querySelector('.diff-text')!.textContent!.slice(1) === text) as HTMLElement
const reviewBox = () => section('Conversation')!.querySelector('[aria-label="Your review"]') as HTMLElement

test('Add to review holds a line comment in Gouda, and it shows at its line and in the review box', async () => {
  const fake = await mount()
  await waitFor(() => expect(line('four')).toBeTruthy())
  fireEvent.click(within(line('four')).getByLabelText('Comment on this line'))
  fireEvent.input(await within(diff()).findByLabelText('Comment on this line…'), { target: { value: 'Why remove this?' } })
  fake.routes[PENDING] = [held(1, 4, 'Why remove this?', { side: 'LEFT' })]
  fireEvent.click(within(diff()).getByText('Add to review'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: PENDING, body: { body: 'Why remove this?', path: 'src/a.ts', line: 4, side: 'LEFT' } }))
  await waitFor(() => expect(within(diff()).queryByLabelText('Comment on this line…')).toBeNull())
  expect(fake.calls.some((c) => c.path === `${PR_PATH}/review-comments`)).toBe(false)

  const card = await within(diff()).findByLabelText('Pending comment on line 4')
  expect(card.previousElementSibling?.querySelector('.diff-text')?.textContent).toBe('-four')
  expect(within(card).getByText('Why remove this?')).toBeTruthy()
  await waitFor(() => expect(within(reviewBox()).getByText('1 pending comment')).toBeTruthy())
})

test('Comment now still posts the line comment straight away', async () => {
  const fake = await mount()
  await waitFor(() => expect(line('six')).toBeTruthy())
  fireEvent.click(within(line('six')).getByLabelText('Comment on this line'))
  fireEvent.input(await within(diff()).findByLabelText('Comment on this line…'), { target: { value: 'Now' } })
  fireEvent.click(within(diff()).getByText('Comment now'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/review-comments`, body: { body: 'Now', path: 'src/a.ts', line: 6, side: 'RIGHT' } }))
  expect(fake.calls.some((c) => c.method === 'POST' && c.path === PENDING)).toBe(false)
})

test('the review box lists pending comments where they land, and each can be discarded there or in the diff', async () => {
  const fake = await mount([held(1, 4, 'Rename this'), held(2, 6, 'And this', { startLine: 5, startSide: 'RIGHT' })])
  await waitFor(() => expect(within(reviewBox()).getByText('2 pending comments')).toBeTruthy())
  const rows = within(reviewBox()).getAllByRole('listitem')
  expect(rows.map((r) => r.querySelector('.pr-link')!.textContent)).toEqual(['a.ts, line 4', 'a.ts, lines 5–6'])
  expect(rows[0]!.textContent).toContain('Rename this')

  fireEvent.click(within(rows[0]!).getByLabelText('Discard'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${PENDING}/1` }))

  fireEvent.click(within(await within(diff()).findByLabelText('Pending comment on line 6')).getByLabelText('Discard'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${PENDING}/2` }))
})

test('submitting a review sends the verdict, and pending comments alone are enough for Comment', async () => {
  const fake = await mount([held(1, 4, 'Nit')])
  await waitFor(() => expect(within(reviewBox()).getByText('1 pending comment')).toBeTruthy())
  const submit = within(reviewBox()).getByText('Comment', { selector: 'button' }) as HTMLButtonElement
  expect(submit.disabled).toBe(false)
  fake.routes[PENDING] = []
  fireEvent.click(submit)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/reviews`, body: { event: 'COMMENT', body: '' } }))
  await waitFor(() => expect(within(reviewBox()).queryByText('1 pending comment')).toBeNull())
  expect((within(reviewBox()).getByText('Comment', { selector: 'button' }) as HTMLButtonElement).disabled).toBe(true)
})

test("teams show as chips beside people, and Request team… picks from the org's teams", async () => {
  const fake = await mount([], {
    [PR_PATH]: pullDetail({ requestedReviewers: ['ana'], requestedTeams: [{ slug: 'web', name: 'Web' }] }),
    '/v1/github/repos/acme/widgets/teams': [{ slug: 'core-api', name: 'Core API' }, { slug: 'web', name: 'Web' }],
  })
  const fold = section('Reviewers')!
  expect(fold.querySelector('.g-fold-count')!.textContent).toBe('2')
  expect(within(fold).getByLabelText('Requested teams').textContent).toBe('Web')
  fireEvent.click(within(fold).getByLabelText('Remove Web'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${PR_PATH}/requested-teams/web` }))

  fireEvent.click(within(fold).getByText('Request team…'))
  await waitFor(() => expect(within(fold).getAllByRole('option').map((o) => o.textContent)).toEqual(['Core API']))
  fireEvent.click(within(fold).getByRole('option'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/requested-teams`, body: { slug: 'core-api' } }))
})
