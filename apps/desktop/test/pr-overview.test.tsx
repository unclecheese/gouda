import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { coded, mountShell, openPr, PR_PATH, pullDetail, section } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const tool = () => screen.getAllByRole('button').find((b) => b.classList.contains('tool') && b.querySelector('svg') && (b.title === 'Pull request' || b.title === 'No pull request for this branch'))!
const row = (name: string) => screen.getAllByRole('button').find((b) => b.classList.contains('wt-row') && b.querySelector('.wt-name')?.textContent === name)!
const fact = (label: string) => [...document.querySelectorAll('.g-fact')].find((f) => f.querySelector('dt')?.textContent === label)?.querySelector('dd')

test('the tool is live for a worktree with a pull request, and disabled with a reason otherwise', async () => {
  mountShell()
  await waitFor(() => expect(row('lonely')).toBeTruthy())
  fireEvent.click(row('lonely'))
  await waitFor(() => expect(tool().title).toBe('No pull request for this branch'))
  expect((tool() as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(row('feature'))
  await waitFor(() => expect(tool().title).toBe('Pull request'))
  fireEvent.click(tool())
  expect(await screen.findByText('Add widgets')).toBeTruthy()
})

test('⌘⇧R opens the tool', async () => {
  mountShell({}, { app: true })
  await waitFor(() => expect(row('feature')).toBeTruthy())
  fireEvent.keyDown(window, { key: 'R', metaKey: true, shiftKey: true })
  expect(await screen.findByText('Add widgets')).toBeTruthy()
})

test('the overview shows the number, title, state, author, branches, review, checks and age', async () => {
  await openPr({
    [PR_PATH]: pullDetail({
      reviews: [
        { id: 'r1', author: 'ana', state: 'APPROVED', body: null, submittedAt: 1 },
        { id: 'r2', author: 'cy', state: 'CHANGES_REQUESTED', body: null, submittedAt: 2 },
      ],
      checks: [{ name: 'test', status: 'FAILURE', url: null, runId: 1 }, { name: 'lint', status: 'IN_PROGRESS', url: null, runId: null }],
    }),
  })
  expect(document.querySelector('.pr-eyebrow')!.textContent).toBe('#7')
  expect(fact('State')!.textContent).toBe('Open')
  expect(fact('Author')!.textContent).toBe('octocat')
  expect(fact('Branch')!.textContent).toBe('feature→main')
  const review = within(fact('Review') as HTMLElement).getByText('Changes requested')
  expect(review.title).toBe('Changes requested by cy')
  expect(fact('Checks')!.textContent).toBe('1 check failing')
  expect(fact('Checks')!.querySelector('.g-status-dot')!.hasAttribute('data-mixed')).toBe(true)
  expect(fact('Updated')!.textContent).toBe('3h ago')
})

test('a draft with no reviews or checks says so', async () => {
  await openPr({ [PR_PATH]: pullDetail({ pull: { draft: true, updatedAt: null } }) })
  expect(fact('State')!.textContent).toBe('Draft')
  expect(fact('Review')!.textContent).toBe('No reviews')
  expect(fact('Checks')!.textContent).toBe('No checks')
  expect(fact('Updated')).toBeUndefined()
})

test('the description is sanitised HTML with a copy button, and offers to add one when empty', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ pull: { bodyHtml: '<p>Adds <a href="https://github.com/acme/widgets/issues/3">#3</a></p><script>bad()</script><img src=x onerror="bad()">' } }) })
  const description = section('Description')!
  expect(description.textContent).toContain('Adds #3')
  expect(description.querySelector('script')).toBeNull()
  expect(description.querySelector('img')!.getAttribute('onerror')).toBeNull()
  expect(within(description).getByLabelText('Copy description')).toBeTruthy()
  cleanup()
  localStorage.clear()
  await openPr()
  expect(within(section('Description')!).queryByLabelText('Copy description')).toBeNull()
  expect(within(section('Description')!).getByRole('button', { name: 'Add description' })).toBeTruthy()
  expect(fake).toBeTruthy()
})

test('the panel re-reads on pr-synced for its pull, and when the window regains focus', async () => {
  const fake = await openPr()
  const reads = () => fake.calls.filter((c) => c.path === PR_PATH).length
  const before = reads()
  fake.routes[PR_PATH] = pullDetail({ pull: { title: 'Renamed' } })
  fake.emit('github:pr-synced', { repo: 'acme/widgets', number: 8, headSha: null })
  fake.emit('github:pr-synced', { repo: 'acme/widgets', number: 7, headSha: 'abc123' })
  expect(await screen.findByText('Renamed')).toBeTruthy()
  expect(reads()).toBe(before + 1)
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(reads()).toBe(before + 2))
})

test('collapsing the sections column is remembered', async () => {
  await openPr()
  fireEvent.click(screen.getByLabelText('Hide details'))
  expect(document.querySelector('.pr-title')).toBeNull()
  cleanup()
  mountShell({}, { tool: 'pr' })
  expect(await screen.findByLabelText('Show details')).toBeTruthy()
  expect(document.querySelector('.pr-title')).toBeNull()
})

test("a pull that can't load because the token expired offers to reconnect", async () => {
  mountShell({ [PR_PATH]: coded('reauth', 401) }, { tool: 'pr' })
  expect(await screen.findByText("GitHub turned down Gouda's sign-in. Reconnect GitHub.")).toBeTruthy()
  fireEvent.click(screen.getByText('Reconnect GitHub'))
  await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
})
