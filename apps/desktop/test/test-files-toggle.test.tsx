import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { testMatcher, type TestFilter } from '@gouda/core/test-files.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { fakeApi } from './fake-api.ts'
import { filesRoute, openPr, prFile, section } from './pr-support.tsx'
import './memory-storage.ts'

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'
const branchFile = (path: string, additions: number) => ({ path, status: 'modified', additions, deletions: 0, onDisk: true })

function changes() {
  const fake = fakeApi({
    [base]: {
      files: [
        { path: 'src/a.ts', staged: 'modified', unstaged: null, additions: 1, deletions: 0 },
        { path: 'src/a.test.ts', staged: null, unstaged: 'modified', additions: 1, deletions: 0 },
        { path: 'src/b.ts', staged: null, unstaged: 'modified', additions: 1, deletions: 0 },
      ],
    },
    [`${base}/branch`]: { base: 'origin/main', mergeBase: 'b0', files: [branchFile('src/a.test.ts', 4), branchFile('src/a.ts', 2), branchFile('spec/b_spec.rb', 1)] },
    [`${base}/branch/diff?path=src%2Fa.test.ts`]: { diff: '@@ -0,0 +1 @@\n+it works\n' },
    [`${base}/branch/diff?path=src%2Fa.ts`]: { diff: '@@ -0,0 +1 @@\n+export const a = 1\n' },
    [`POST ${base}/stage`]: {},
  })
  const [shown, show] = createSignal(true)
  const tests: TestFilter = { isTest: testMatcher(null), shown, show }
  render(() => <ChangesView api={fake.api} worktreeId="w1" projectId="p1" defaultBranch="main" onError={(e) => { throw e }} tests={tests} />)
  return fake
}

const rows = () => [...document.querySelectorAll('.changes-body:not([hidden]) .changes-row')].map((row) => row.getAttribute('title') ?? row.textContent)
const counts = () => [...document.querySelectorAll('.changes-body:not([hidden]) .diff-file-count')].map((count) => count.textContent)

test('the branch’s changes say how many files they hold, and hiding tests leaves them out and moves off one that was open', async () => {
  changes()
  await screen.findByText('+it works')
  expect(counts()).toEqual(['3 files'])

  fireEvent.click(screen.getByRole('switch', { name: 'Show tests' }))
  await waitFor(() => expect(rows()).toEqual(['src/a.ts']))
  expect(counts()).toEqual(['1 file · 2 tests hidden'])
  expect(document.querySelector('.changes-totals')!.textContent).toBe('+2 −0')
  await screen.findByText('+export const a = 1')
  expect((screen.getByRole('switch', { name: 'Show tests' }) as HTMLInputElement).checked).toBe(false)
})

test('the uncommitted changes leave tests out of their lists while hidden, but Stage all still takes them in', async () => {
  const fake = changes()
  await screen.findByText('Against origin/main')
  fireEvent.click(screen.getByRole('tab', { name: 'Unstaged' }))
  fireEvent.click(screen.getByRole('switch', { name: 'Show tests' }))
  await waitFor(() => expect(counts()).toEqual(['1 file', '1 file · 1 test hidden']))

  fireEvent.click(screen.getByTitle('Stage all'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${base}/stage`, body: { paths: ['src/a.test.ts', 'src/b.ts'] } }))
})

test('the pull request’s diff says how many files it holds, and hiding tests leaves them out of it and the Files list until one is asked for', async () => {
  await openPr(filesRoute([prFile('src/a.ts'), prFile('src/__tests__/a.ts', { patch: '@@ -1 +1 @@\n-old\n+new test' }), prFile('e2e/login.ts')]))
  const bar = await waitFor(() => document.querySelector('.pr-diff-bar') as HTMLElement)
  await waitFor(() => expect(within(bar).getByText('3 files')).toBeTruthy())

  fireEvent.click(within(bar).getByRole('switch', { name: 'Show tests' }))
  expect(bar.querySelector('.diff-file-count')!.textContent).toBe('1 file · 2 tests hidden')
  expect([...document.querySelectorAll('.pr-diff section')].map((file) => file.getAttribute('aria-label'))).toEqual(['src/a.ts'])
  expect(section('Files')!.querySelector('.g-fold-count')!.textContent).toBe('1')

  fireEvent.click(within(bar).getByRole('switch', { name: 'Show tests' }))
  await waitFor(() => expect(document.querySelectorAll('.pr-diff section')).toHaveLength(3))
  expect(JSON.parse(localStorage.getItem('gouda.ui')!).showTests).toBe(true)
})
