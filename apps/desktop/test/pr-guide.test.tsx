import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { DiffItem, Guide, GuideView, StoredGuide } from '@gouda/plugin-github/guide/model.ts'
import { filesRoute, openPr, prFile } from './pr-support.tsx'

const GUIDE_PATH = '/v1/worktrees/feature/guide'

const scrolled: Element[] = []
beforeEach(() => {
  localStorage.clear()
  scrolled.length = 0
  Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this) })
})
afterEach(cleanup)

const item = (id: string, patch: string): DiffItem => ({ id, path: id.replace(/#\d+$/, ''), oldPath: null, patch, note: '' })

const GUIDE: Guide = {
  summary: 'Adds **widgets**.',
  steps: [
    {
      title: 'Count the widgets',
      why: 'Counting comes first.',
      kind: 'core',
      items: [item('src/a.ts#1', '@@ -1,2 +1,2 @@\n context\n-old\n+new')],
      notes: [{ hunk: 'src/a.ts#1', side: 'new', line: 2, text: 'new', tone: 'risk', title: 'Off by one', body: 'Starts at **zero**.' }],
    },
    { title: 'Test it', why: 'Tests.', kind: 'supporting', items: [item('test/a.test.ts#1', '@@ -0,0 +1 @@\n+test')], notes: [] },
  ],
  uncovered: [item('README.md#1', '@@ -1 +1 @@\n-a\n+b')],
  repeated: 0,
  unknown: 0,
  misplacedNotes: 1,
}

const stored = (extra: Partial<StoredGuide> = {}): StoredGuide => ({
  status: 'ready', pullNumber: 7, baseRef: 'main', baseSha: 'base', headSha: 'abc123', sessionId: 's1', error: null, guide: GUIDE,
  progress: { pages: [], notes: [] }, costUsd: 0.42, createdAt: 1, updatedAt: 2, ...extra,
})

const view = (guide: StoredGuide | null, extra: Partial<GuideView> = {}): GuideView => ({ pull: { number: 7, headSha: 'abc123' }, guide, stale: false, matchesPull: !!guide, ...extra })

const openGuide = async (routes: Record<string, unknown>) => {
  const fake = await openPr(routes)
  fireEvent.click(screen.getByRole('tab', { name: 'Guide' }))
  return fake
}

const page = () => document.querySelector('.guide-page') as HTMLElement
const shownPage = () => waitFor(() => {
  expect(page()).not.toBeNull()
  return page()
})

test('the Guide tab offers to write a guide, with an optional focus, and says so while Claude writes it', async () => {
  const fake = await openGuide({
    [GUIDE_PATH]: view(null),
    [`POST ${GUIDE_PATH}/generate`]: () => view(stored({ status: 'generating', guide: null })),
  })

  fireEvent.click(await screen.findByText('Write a guide…'))
  fireEvent.input(screen.getByLabelText('Focus'), { target: { value: 'The counting.' } })
  fireEvent.click(screen.getByText('Write guide'))

  expect(await screen.findByText('Claude is writing the guide…')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'POST', path: `${GUIDE_PATH}/generate`, body: { focus: 'The counting.' } })
  expect(screen.getByText('Watch Claude')).toBeTruthy()
  fireEvent.click(screen.getByText('Stop'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${GUIDE_PATH}/stop`, body: undefined }))
})

test('a guide reads as a path: the overview, each step with its hunks and notes, the hunks it left out, and a wrap-up', async () => {
  const fake = await openGuide({ [GUIDE_PATH]: view(stored()), [`POST ${GUIDE_PATH}/progress`]: () => view(stored()) })

  const rail = await screen.findByRole('navigation', { name: 'Review path' })
  expect([...rail.querySelectorAll('.guide-rail-title')].map((row) => row.textContent)).toEqual(['Overview', 'Count the widgets', 'Test it', 'Not covered by the guide', 'Wrap-up'])
  expect(within(page()).getByText('widgets').tagName).toBe('STRONG')
  expect(page().textContent).toContain("1 hunk wasn't covered by the guide")
  expect(page().textContent).toContain("1 note that didn't fit was left out")
  expect(page().textContent).toContain('1 risk')

  fireEvent.click(within(page()).getByText('Start the path'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: `${GUIDE_PATH}/progress`, body: { page: 'overview', done: true } })
  expect(within(page()).getByText('Step 1 of 3')).toBeTruthy()
  expect(within(page()).getByText('src/a.ts:1')).toBeTruthy()
  expect(within(page()).getByText('Counting comes first.')).toBeTruthy()
  const note = page().querySelector('.guide-note[data-tone="risk"]') as HTMLElement
  expect(note.previousElementSibling?.textContent).toContain('new')
  expect(within(note).getByText('Off by one')).toBeTruthy()

  fireEvent.click(within(note).getByText('Mark checked'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: `${GUIDE_PATH}/progress`, body: { note: 'src/a.ts#1:new:2', done: true } })
  fireEvent.click(within(page()).getByText('Mark reviewed & continue'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: `${GUIDE_PATH}/progress`, body: { page: 'step-1', done: true } })
  expect(within(page()).getByText('Test it', { selector: 'h2' })).toBeTruthy()

  fireEvent.click(within(rail).getByText('Not covered by the guide'))
  expect(within(page()).getByText('README.md:1')).toBeTruthy()
  fireEvent.click(within(rail).getByText('Wrap-up'))
  expect(within(page()).getByRole('checkbox')).toBeTruthy()
  expect(page().textContent).toContain('src/a.ts:2')
})

test('a guide opens on the first page not done, and keeps the page it was on when the tab comes back', async () => {
  await openGuide({ [GUIDE_PATH]: view(stored({ createdAt: 10, progress: { pages: ['overview', 'step-1'], notes: [] } })) })

  expect(await within(await shownPage()).findByText('Test it', { selector: 'h2' })).toBeTruthy()
  expect(document.querySelectorAll('.guide-rail-row[data-done]')).toHaveLength(2)
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Review path' })).getByText('Wrap-up'))
  fireEvent.click(screen.getByRole('tab', { name: 'Diff' }))
  fireEvent.click(screen.getByRole('tab', { name: 'Guide' }))
  expect(await within(await shownPage()).findByText('Wrap-up', { selector: 'h2' })).toBeTruthy()
})

test('Show in diff switches to the diff at the note’s line', async () => {
  await openGuide({
    ...filesRoute([prFile('src/a.ts', { patch: '@@ -1,2 +1,2 @@\n context\n-old\n+new' })]),
    [GUIDE_PATH]: view(stored({ createdAt: 20, progress: { pages: ['overview'], notes: [] } })),
  })

  fireEvent.click(await within(await shownPage()).findByText('Show in diff'))

  await waitFor(() => expect(scrolled.some((el) => el.closest('section[aria-label="src/a.ts"]') && el.textContent?.includes('new'))).toBe(true))
  expect(document.querySelector('.pr-main-pane')!.hasAttribute('hidden')).toBe(false)
  expect(document.querySelector('.guide')).toBeNull()
})

test('a stale guide or one off the pull request’s head says so, and a failed one offers to try again', async () => {
  await openGuide({ [GUIDE_PATH]: view(stored(), { stale: true }) })
  expect(await screen.findByText(/New commits have landed/)).toBeTruthy()
  cleanup()

  await openGuide({ [GUIDE_PATH]: view(stored(), { matchesPull: false, pull: { number: 7, headSha: 'def456' } }) })
  expect(await screen.findByText(/at a different commit/)).toBeTruthy()
  cleanup()

  await openGuide({ [GUIDE_PATH]: view(stored({ status: 'failed', guide: null, error: 'Claude ended its turn without a reply.' })) })
  expect(await screen.findByText('Claude ended its turn without a reply.')).toBeTruthy()
  fireEvent.click(screen.getByText('Try again…'))
  expect(screen.getByText('Regenerate the review guide')).toBeTruthy()
})

const openDiff = async (routes: Record<string, unknown>) => {
  const fake = await openPr({ ...filesRoute([prFile('src/a.ts', { patch: '@@ -1,2 +1,2 @@\n context\n-old\n+new' })]), ...routes })
  fireEvent.click(screen.getByRole('tab', { name: 'Diff' }))
  await waitFor(() => expect(document.querySelector('.pr-diff section[aria-label="src/a.ts"] .diff-line')).not.toBeNull())
  return fake
}
const diffFile = () => document.querySelector('.pr-diff section[aria-label="src/a.ts"]') as HTMLElement

test("the diff shows the guide's notes under their lines, with a dot beside each, while the guide is on the pull request's head", async () => {
  await openDiff({ [GUIDE_PATH]: view(stored({ createdAt: 30 })) })

  const note = await waitFor(() => {
    const found = diffFile().querySelector('.guide-note[data-tone="risk"]') as HTMLElement
    expect(found).not.toBeNull()
    return found
  })
  expect(note.previousElementSibling?.textContent).toContain('new')
  expect(within(note).getByText('Off by one')).toBeTruthy()
  const dotted = [...diffFile().querySelectorAll('.diff-line')].filter((line) => line.querySelector('.guide-gutter-dot'))
  expect(dotted.map((line) => line.textContent)).toEqual([expect.stringContaining('new')])
  expect(dotted[0]!.querySelector('.guide-gutter-dot')!.getAttribute('data-tone')).toBe('risk')
})

test("a guide written for another commit puts nothing on the diff", async () => {
  await openDiff({ [GUIDE_PATH]: view(stored({ createdAt: 31 }), { matchesPull: false, pull: { number: 7, headSha: 'def456' } }) })

  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(diffFile().querySelector('.guide-note')).toBeNull()
  expect(diffFile().querySelector('.guide-gutter-dot')).toBeNull()
})

test('a note checked on the diff is checked in the guide, and Open in guide goes to its step with it in view', async () => {
  const fake = await openDiff({
    [GUIDE_PATH]: view(stored({ createdAt: 32, progress: { pages: ['overview', 'step-1', 'step-2'], notes: [] } })),
    [`POST ${GUIDE_PATH}/progress`]: (mark: { note: string; done: boolean }) => view(stored({ createdAt: 32, progress: { pages: ['overview', 'step-1', 'step-2'], notes: mark.done ? [mark.note] : [] } })),
  })
  const note = await waitFor(() => {
    const found = diffFile().querySelector('.guide-note') as HTMLElement
    expect(found).not.toBeNull()
    return found
  })

  fireEvent.click(within(note).getByText('Mark checked'))
  expect(fake.calls).toContainEqual({ method: 'POST', path: `${GUIDE_PATH}/progress`, body: { note: 'src/a.ts#1:new:2', done: true } })
  await waitFor(() => expect(note.hasAttribute('data-checked')).toBe(true))
  fireEvent.click(within(note).getByText('Uncheck'))
  await waitFor(() => expect(note.hasAttribute('data-checked')).toBe(false))
  fireEvent.click(within(note).getByText('Open in guide'))

  const guideNote = await waitFor(() => {
    const found = page()?.querySelector('[data-note="src/a.ts#1:new:2"]') as HTMLElement | undefined
    expect(found).toBeTruthy()
    return found
  })
  expect(within(page()).getByText('Step 1 of 3')).toBeTruthy()
  await waitFor(() => expect(scrolled).toContain(guideNote))
})

test('a read of the guide while a mark is on its way leaves the mark shown', async () => {
  let answer: (next: GuideView) => void = () => undefined
  const fake = await openDiff({
    [GUIDE_PATH]: view(stored({ createdAt: 33 })),
    [`POST ${GUIDE_PATH}/progress`]: () => new Promise<GuideView>((resolve) => (answer = resolve)),
  })
  const note = await waitFor(() => {
    const found = diffFile().querySelector('.guide-note') as HTMLElement
    expect(found).not.toBeNull()
    return found
  })

  fireEvent.click(within(note).getByText('Mark checked'))
  fake.emit('github:guide-changed', { worktreeId: 'feature' })
  await waitFor(() => expect(fake.calls.filter((call) => call.path === GUIDE_PATH).length).toBeGreaterThan(1))
  await new Promise((resolve) => setTimeout(resolve, 20))

  expect(note.hasAttribute('data-checked')).toBe(true)
  answer(view(stored({ createdAt: 33, progress: { pages: [], notes: ['src/a.ts#1:new:2'] } })))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(note.hasAttribute('data-checked')).toBe(true)
})
