import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { filesRoute, openPr, PR_PATH, prFile, pullDetail } from './pr-support.tsx'

const MENTIONS = '/v1/github/repos/acme/widgets/mentions'

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

const people = pullDetail({
  reviews: [{ id: 'R_1', author: 'bo', state: 'APPROVED', body: null, submittedAt: 1 }],
  comments: [
    { id: 'IC_1', author: 'ana', body: '<p>Hi</p>', createdAt: 2 },
    { id: 'IC_2', author: 'dependabot[bot]', body: '<p>Bump</p>', createdAt: 3 },
  ],
})

/** Types `text` into `box` with the caret at `caret`, the end by default, as a person typing there would leave it. */
function type(box: HTMLTextAreaElement, text: string, caret = text.length) {
  box.value = text
  box.setSelectionRange(caret, caret)
  fireEvent.input(box)
}

const rows = () => [...document.querySelectorAll('.pr-mention-row')].map((row) => row.textContent)
const listed = () => screen.queryByRole('listbox', { name: 'People to mention' })

test('an @ in a comment offers the pull request’s people first, then GitHub’s with names, and the arrows and Enter pick one', async () => {
  const fake = await openPr({ [PR_PATH]: people, [`${MENTIONS}?q=`]: [{ login: 'zed', name: 'Zed Zane' }, { login: 'ana', name: 'Ana Lima' }] })
  const box = screen.getByLabelText('Leave a comment…') as HTMLTextAreaElement
  type(box, 'Thanks @')
  await waitFor(() => expect(rows()).toEqual(['octocat', 'bo', 'anaAna Lima', 'zedZed Zane']))
  expect(box.getAttribute('aria-expanded')).toBe('true')

  fireEvent.keyDown(box, { key: 'ArrowDown' })
  fireEvent.keyDown(box, { key: 'ArrowDown' })
  expect(document.querySelector('.pr-mention-row[aria-selected="true"]')!.textContent).toBe('anaAna Lima')
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('Thanks @ana ')
  expect(listed()).toBeNull()

  fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/comments`, body: { body: 'Thanks @ana' } }))
})

test('typing after the @ narrows to who GitHub finds by login or name, and Tab picks one mid-sentence without doubling the space', async () => {
  const fake = await openPr({ [PR_PATH]: people, [`${MENTIONS}?q=fel`]: [{ login: 'felipesk', name: 'Felipe' }] })
  const box = screen.getByLabelText('Leave a comment…') as HTMLTextAreaElement
  type(box, 'cc @fel please', 7)
  await waitFor(() => expect(rows()).toEqual(['felipeskFelipe']))
  fireEvent.click(document.querySelector('.pr-mention-row')!)
  fireEvent.keyDown(box, { key: 'Tab' })
  expect(box.value).toBe('cc @felipesk please')
  expect(box.selectionStart).toBe('cc @felipesk'.length)
  expect(fake.calls.filter((call) => call.path.startsWith(MENTIONS)).map((call) => call.path)).toEqual([`${MENTIONS}?q=fel`])
})

test('Escape puts the list away until the next @, and an @ inside a word offers no one', async () => {
  await openPr({ [PR_PATH]: people })
  const box = screen.getByLabelText('Leave a comment…') as HTMLTextAreaElement
  type(box, 'Ask @b')
  await waitFor(() => expect(rows()).toEqual(['bo']))
  fireEvent.keyDown(box, { key: 'Escape' })
  expect(listed()).toBeNull()
  fireEvent.keyUp(box, { key: 'Escape' })
  type(box, 'Ask @bo')
  expect(listed()).toBeNull()
  type(box, 'Ask @bo or @a')
  await waitFor(() => expect(rows()).toEqual(['ana', 'octocat']))

  type(box, 'mail me@a')
  expect(listed()).toBeNull()
})

test('in a line comment, Escape puts the list away first and cancels the comment only after', async () => {
  await openPr({
    [PR_PATH]: people,
    ...filesRoute([prFile('src/a.ts', { patch: ['@@ -1,2 +1,2 @@', ' one', '-two', '+TWO'].join('\n') })]),
  })
  const diff = () => document.querySelector('.pr-diff') as HTMLElement
  const line = await waitFor(() => [...diff().querySelectorAll('.diff-line')].find((l) => l.querySelector('.diff-text')!.textContent === '+TWO') as HTMLElement)
  fireEvent.click(within(line).getByLabelText('Comment on this line'))
  const box = (await within(diff()).findByLabelText('Comment on this line…')) as HTMLTextAreaElement
  type(box, '@an')
  await waitFor(() => expect(rows()).toEqual(['ana']))
  fireEvent.keyDown(box, { key: 'Escape' })
  expect(listed()).toBeNull()
  expect(within(diff()).queryByLabelText('Comment on this line…')).not.toBeNull()
  fireEvent.keyDown(box, { key: 'Escape' })
  expect(within(diff()).queryByLabelText('Comment on this line…')).toBeNull()
})
