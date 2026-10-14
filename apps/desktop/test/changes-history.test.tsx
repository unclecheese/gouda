import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import type { GitStatus } from '@gouda/protocol/domain.ts'
import type { CommitDetail, CommitLog, LogCommit } from '@gouda/plugin-changes/contract/changes.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const base = '/v1/worktrees/w1/changes'
const head = 'a'.repeat(40)
const clean: GitStatus = { branch: 'feature', head, dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0 }

const commit = (n: number, fields: Partial<LogCommit> = {}): LogCommit => ({
  sha: String(n).repeat(40).slice(0, 40),
  parents: [String(n + 1).repeat(40).slice(0, 40)],
  subject: `Commit ${n}`,
  author: 'Ada',
  at: Date.now() - 2 * 3_600_000,
  refs: [],
  pushed: true,
  onBase: false,
  ...fields,
})

const page = (commits: LogCommit[], more = false, at = head, pushRemote: string | null = 'fork'): CommitLog => ({ head: at, base: 'main', pushRemote, commits, more })

function setup(routes: Record<string, unknown>) {
  const fake = fakeApi({ ...unchangedBranch(base), [base]: { files: [] }, ...routes })
  render(() => <ChangesView api={fake.api} worktreeId="w1" projectId="p1" git={clean} defaultBranch="main" onError={(e) => { throw e }} />)
  showUnstaged()
  return fake
}

const openHistory = async () => fireEvent.click(await screen.findByRole('tab', { name: 'History' }))
const row = (subject: string) => screen.getByText(subject, { selector: '.history-subject' }).closest('.history-row') as HTMLElement

test('Changes and History are tabs, with the branch bar above both', async () => {
  setup({ [`${base}/log`]: page([commit(1)]) })
  expect((await screen.findByRole('tab', { name: 'Changes' })).getAttribute('aria-selected')).toBe('true')
  expect(await screen.findByText('No changes')).toBeTruthy()
  await openHistory()
  expect(await screen.findByText('Commit 1')).toBeTruthy()
  expect(screen.getByText('No changes').closest('[hidden]')).toBeTruthy()
  expect(screen.getByText('feature')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: 'Changes' }))
  expect(screen.getByText('No changes').closest('[hidden]')).toBeNull()
  expect(screen.queryByText('Commit 1')).toBeNull()
})

test('a row shows its short SHA, subject, author, age and refs, and marks unpushed and merge commits', async () => {
  setup({
    [`${base}/log`]: page([
      commit(1, { pushed: false, refs: ['refs/heads/feature'] }),
      commit(2, { parents: ['b'.repeat(40), 'c'.repeat(40)], subject: 'Merge side' }),
      commit(3, { refs: ['refs/remotes/origin/feature', 'refs/tags/v1.2'] }),
    ]),
  })
  await openHistory()
  await screen.findByText('Commit 1')

  const first = within(row('Commit 1'))
  expect(first.getByText('1111111')).toBeTruthy()
  expect(first.getByText('Ada')).toBeTruthy()
  expect(first.getByText('2h ago')).toBeTruthy()
  expect(first.getByText('feature')).toBeTruthy()
  expect(first.getByText('not pushed').title).toBe("fork doesn't have this commit yet")
  expect(first.queryByText('merge')).toBeNull()

  expect(within(row('Merge side')).getByText('merge')).toBeTruthy()
  expect(within(row('Merge side')).queryByText('not pushed')).toBeNull()

  const third = within(row('Commit 3'))
  expect(third.getByText('origin/feature')).toBeTruthy()
  expect(third.getByText('v1.2').closest('[data-kind]')?.getAttribute('data-kind')).toBe('tag')
})

test('without an origin no row is marked unpushed', async () => {
  setup({ [`${base}/log`]: page([commit(1, { pushed: null }), commit(2, { pushed: null })]) })
  await openHistory()
  await screen.findByText('Commit 1')
  expect(screen.queryByText('not pushed')).toBeNull()
})

test('a divider marks where the default branch begins', async () => {
  setup({ [`${base}/log`]: page([commit(1), commit(2), commit(3, { onBase: true }), commit(4, { onBase: true })]) })
  await openHistory()
  await screen.findByText('Commit 1')
  const items = [...document.querySelectorAll('.history-row, .history-divider')].map((el) => el.textContent?.includes('on main') && el.classList.contains('history-divider') ? 'divider' : el.querySelector('.history-subject')?.textContent)
  expect(items).toEqual(['Commit 1', 'Commit 2', 'divider', 'Commit 3', 'Commit 4'])
})

test('Load more fetches the next page from the pinned head and adds it below', async () => {
  const fake = setup({
    [`${base}/log`]: page([commit(1), commit(2)], true),
    [`${base}/log?head=${head}&skip=2`]: page([commit(3)], false),
  })
  await openHistory()
  await screen.findByText('Commit 2')
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
  expect(await screen.findByText('Commit 3')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'GET', path: `${base}/log?head=${head}&skip=2` })
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
})

test('a status with a new head reloads the first page, and one with the same head does not', async () => {
  const fake = setup({ [`${base}/log`]: page([commit(1)]) })
  await openHistory()
  await screen.findByText('Commit 1')
  const loads = () => fake.calls.filter((c) => c.path === `${base}/log`).length

  fake.emit('git:status', { worktreeId: 'w1', status: clean })
  fake.emit('git:status', { worktreeId: 'other', status: { ...clean, head: 'f'.repeat(40) } })
  await Promise.resolve()
  expect(loads()).toBe(1)

  fake.routes[`${base}/log`] = page([commit(0), commit(1)], false, 'f'.repeat(40))
  fake.emit('git:status', { worktreeId: 'w1', status: { ...clean, head: 'f'.repeat(40) } })
  expect(await screen.findByText('Commit 0')).toBeTruthy()
  await waitFor(() => expect(loads()).toBe(2))
})

test('a push, fetch or publish reloads the first page though HEAD stays put', async () => {
  const fake = setup({ [`${base}/log`]: page([commit(1, { pushed: false })]) })
  await openHistory()
  await screen.findByText('not pushed')
  const loads = () => fake.calls.filter((c) => c.path === `${base}/log`).length

  fake.routes[`${base}/log`] = page([commit(1)])
  fake.emit('git:status', { worktreeId: 'w1', status: { ...clean, ahead: 0, behind: 2 } })
  await waitFor(() => expect(screen.queryByText('not pushed')).toBeNull())
  expect(loads()).toBe(2)

  fake.emit('git:status', { worktreeId: 'w1', status: { ...clean, ahead: 0, behind: 2 } })
  await Promise.resolve()
  expect(loads()).toBe(2)
  fake.emit('git:status', { worktreeId: 'w1', status: { ...clean, ahead: 0, behind: 2, upstream: null } })
  await waitFor(() => expect(loads()).toBe(3))
})

test('a branch with no commits says so', async () => {
  setup({ [`${base}/log`]: { head: null, base: 'main', commits: [], more: false } })
  await openHistory()
  expect(await screen.findByText('No commits yet')).toBeTruthy()
})

const sha = '1'.repeat(40)
const detail: CommitDetail = {
  sha,
  parents: ['2'.repeat(40)],
  author: 'Ada',
  email: 'ada@example.com',
  at: Date.UTC(2026, 9, 1, 12, 0),
  message: 'Commit 1\n\nWhy it was made,\nin two lines.',
  files: [
    { path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, onDisk: true },
    { path: 'src/new.ts', from: 'src/old.ts', status: 'renamed', additions: 0, deletions: 0, onDisk: true },
    { path: 'gone.ts', status: 'modified', additions: 1, deletions: 0, onDisk: false },
  ],
}
const commitRoutes = {
  [`${base}/log`]: page([commit(1), commit(2)]),
  [`${base}/commits/${sha}`]: detail,
  [`${base}/commits/${sha}/diff?path=src%2Fa.ts`]: { diff: '@@ -2,3 +2,3 @@\n two\n-3\n+three\n four\n' },
  [`${base}/commits/${sha}/diff?path=src%2Fnew.ts&from=src%2Fold.ts`]: { diff: 'diff --git a/src/old.ts b/src/new.ts\nsimilarity index 100%\nrename from src/old.ts\nrename to src/new.ts\n' },
  [`${base}/commits/${sha}/diff?path=gone.ts`]: { diff: '@@ -1 +1,2 @@\n kept\n+added\n' },
}

function setupDetail(props: { githubRepo?: string | null } = {}) {
  const fake = fakeApi({ ...unchangedBranch(base), [base]: { files: [] }, ...commitRoutes })
  const opened: string[] = []
  const edits: Array<[string, number | undefined, string | undefined]> = []
  render(() => (
    <ChangesView
      api={fake.api}
      worktreeId="w1"
      projectId="p1"
      git={clean}
      defaultBranch="main"
      githubRepo={props.githubRepo ?? null}
      onError={(e) => { throw e }}
      onOpenUrl={(url) => opened.push(url)}
      onOpenInEditor={(path, line, from) => edits.push([path, line, from])}
    />
  ))
  showUnstaged()
  return { fake, opened, edits }
}

const openCommit = async () => {
  await openHistory()
  fireEvent.click(await screen.findByText('Commit 1', { selector: '.history-subject' }))
  return waitFor(() => {
    const panel = document.querySelector<HTMLElement>('.commit-detail')
    if (!panel) throw new Error('No commit detail yet')
    return panel
  })
}

test('selecting a commit shows its whole message, author, date and files, with the first file’s diff', async () => {
  const { fake } = setupDetail()
  const panel = within(await openCommit())
  expect(await panel.findByText('Why it was made,', { exact: false })).toBeTruthy()
  expect(panel.getByText('Commit 1', { selector: '.commit-detail-subject' })).toBeTruthy()
  expect(panel.getByText('Ada')).toBeTruthy()
  expect(panel.getByText('ada@example.com', { exact: false })).toBeTruthy()
  expect(panel.getByText(new Date(detail.at).toLocaleString(), { exact: false })).toBeTruthy()
  expect(panel.getByText('1111111')).toBeTruthy()
  expect(row('Commit 1').classList.contains('selected')).toBe(true)

  const files = [...document.querySelectorAll('.commit-detail-files .changes-row')].map((el) => el.getAttribute('title'))
  expect(files).toEqual(['src/a.ts', 'src/new.ts', 'gone.ts'])
  expect(await panel.findByText('+three')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'GET', path: `${base}/commits/${sha}/diff?path=src%2Fa.ts` })
})

test('a renamed file’s diff is asked for with its old path', async () => {
  const { fake } = setupDetail()
  const panel = within(await openCommit())
  fireEvent.click(await panel.findByText('new.ts'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'GET', path: `${base}/commits/${sha}/diff?path=src%2Fnew.ts&from=src%2Fold.ts` }))
  expect(await panel.findByText('No textual changes.')).toBeTruthy()
})

test('Copy SHA puts the full SHA on the clipboard', async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  setupDetail()
  const panel = within(await openCommit())
  fireEvent.click(await panel.findByRole('button', { name: 'Copy SHA' }))
  expect(writeText).toHaveBeenCalledWith(sha)
})

test('Open on GitHub opens the commit on the project’s repo, and is only offered when it has one', async () => {
  const { opened } = setupDetail({ githubRepo: 'acme/app' })
  const panel = within(await openCommit())
  fireEvent.click(await panel.findByRole('button', { name: 'Open on GitHub' }))
  expect(opened).toEqual([`https://github.com/acme/app/commit/${sha}`])
  cleanup()

  setupDetail()
  const bare = within(await openCommit())
  await bare.findByText('Ada')
  expect(bare.queryByRole('button', { name: 'Open on GitHub' })).toBeNull()
})

test('Open in editor opens the file at a line numbered at the commit, and is off for a file deleted since', async () => {
  const { edits } = setupDetail()
  const panel = within(await openCommit())
  fireEvent.click(await panel.findByRole('button', { name: 'Open line 3 in editor' }))
  fireEvent.click(panel.getByRole('button', { name: 'Open in editor' }))
  expect(edits).toEqual([['src/a.ts', 3, sha], ['src/a.ts', 3, sha]])

  fireEvent.click(panel.getByText('gone.ts'))
  expect(await panel.findByText('+added')).toBeTruthy()
  expect((panel.getByRole('button', { name: 'Open in editor' }) as HTMLButtonElement).disabled).toBe(true)
  expect(panel.queryByRole('button', { name: /^Open line/ })).toBeNull()
})
