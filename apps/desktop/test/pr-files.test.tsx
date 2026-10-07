import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { filesRoute, openPr, PR_PATH, prFile, pullDetail, section } from './pr-support.tsx'

const scrolled: Element[] = []
beforeEach(() => {
  localStorage.clear()
  scrolled.length = 0
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this) })
})
afterEach(cleanup)

const diffFile = (path: string) => document.querySelector(`.pr-diff section[aria-label="${path}"]`) as HTMLElement

test('changed files show a status letter, the path and line counts', async () => {
  await openPr(filesRoute([prFile('src/a.ts', { additions: 3, deletions: 2 }), prFile('src/new.ts', { status: 'added' }), prFile('old.ts', { status: 'removed' })]))
  const fold = section('Files')!
  await waitFor(() => expect(within(fold).getAllByRole('checkbox')).toHaveLength(3))
  const rows = [...fold.querySelectorAll('.pr-file .pr-row')].map((r) => r.textContent)
  expect(rows).toEqual(['Msrc/a.ts+3 −2', 'Asrc/new.ts+1 −1', 'Dold.ts+1 −1'])
  expect(fold.querySelector('.g-fold-count')!.textContent).toBe('3')
})

test('ticking Viewed is remembered by the service and dims the path', async () => {
  const fake = await openPr(filesRoute([prFile('src/a.ts')]))
  const box = await screen.findByLabelText('Mark src/a.ts viewed')
  fireEvent.click(box)
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/viewed`, body: { path: 'src/a.ts', viewed: true } }))
  expect(box.closest('.pr-file')!.hasAttribute('data-viewed')).toBe(true)
})

test('a capped file list warns that it is incomplete; an empty one says so', async () => {
  await openPr(filesRoute([prFile('a.ts')], { kind: 'incomplete', received: 3000, reportedTotal: 3412, limit: 3000 }))
  expect(await screen.findByText('GitHub sent 3,000 of 3,412 changed files, which is the most it sends for one pull request.')).toBeTruthy()
  cleanup()
  localStorage.clear()
  await openPr()
  expect(await within(section('Files')!).findByText('No changed files')).toBeTruthy()
})

test("the diff shows every file's changes, and clicking a file or a conflict scrolls to it", async () => {
  await openPr({
    ...filesRoute([prFile('src/a.ts'), prFile('src/b.ts', { patch: '@@ -1 +1 @@\n-before\n+after' })]),
    [PR_PATH]: pullDetail({ pull: { mergeable: 'CONFLICTING' } }),
    [`${PR_PATH}/conflicts?base=main`]: { available: true, files: ['src/a.ts'] },
  })
  await waitFor(() => expect(diffFile('src/b.ts')).toBeTruthy())
  expect(within(diffFile('src/b.ts')).getByText('+after')).toBeTruthy()
  fireEvent.click(within(section('Files')!).getByText('src/b.ts'))
  await waitFor(() => expect(scrolled).toContain(diffFile('src/b.ts')))
  fireEvent.click(within(document.querySelector('.pr-conflicts') as HTMLElement).getByText('src/a.ts'))
  await waitFor(() => expect(scrolled).toContain(diffFile('src/a.ts')))
})

test('the lines between hunks expand from the full file', async () => {
  const fake = await openPr({
    ...filesRoute([prFile('src/a.ts', { patch: '@@ -3,1 +3,1 @@\n-three\n+THREE', sha: 'c'.repeat(40) })]),
    [`/v1/github/repos/acme/widgets/blobs/${'c'.repeat(40)}`]: { text: 'one\ntwo\nTHREE\nfour\n' },
  })
  const file = await waitFor(() => diffFile('src/a.ts'))
  fireEvent.click(within(file).getByText('Show 2 hidden lines'))
  expect(await within(file).findByText('two')).toBeTruthy()
  expect(within(file).getByText('one')).toBeTruthy()
  fireEvent.click(within(file).getByText('Show the rest of the file'))
  expect(await within(file).findByText('four')).toBeTruthy()
  expect(fake.calls.filter((c) => c.path.includes('/blobs/'))).toHaveLength(2)
})

test('find in the diff counts matches and steps through them', async () => {
  await openPr(filesRoute([
    prFile('src/a.ts', { patch: '@@ -1,2 +1,2 @@\n-widget one\n+Widget two\n context' }),
    prFile('src/b.ts', { patch: '@@ -1 +1 @@\n-nothing\n+a widget' }),
  ]))
  await waitFor(() => expect(diffFile('src/b.ts')).toBeTruthy())
  fireEvent.keyDown(document.querySelector('.pr-diff')!, { key: 'f', metaKey: true })
  const input = await screen.findByLabelText('Find in diff')
  fireEvent.input(input, { target: { value: 'widget' } })
  expect(screen.getByText('1 of 3')).toBeTruthy()
  expect(document.querySelectorAll('.pr-diff mark.diff-match')).toHaveLength(3)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(screen.getByText('3 of 3')).toBeTruthy()
  const current = document.querySelector('.pr-diff .diff-line[data-current]')!
  expect(current.closest('section')!.getAttribute('aria-label')).toBe('src/b.ts')
  await waitFor(() => expect(scrolled).toContain(current))
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(screen.getByText('2 of 3')).toBeTruthy()
  fireEvent.input(input, { target: { value: 'zebra' } })
  expect(screen.getByText('No matches')).toBeTruthy()
})
