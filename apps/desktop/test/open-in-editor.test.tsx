import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'
import { filesRoute, mountShell, PR_PATH, prFile, pullDetail } from './pr-support.tsx'
import './memory-storage.ts'

beforeEach(() => {
  localStorage.clear()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

const TEXT = 'one\ntwo\nthree\nfour\nfive\n'
const offset = (line: number) => TEXT.split('\n').slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0)

const editorRoutes = (worktreeId: string, path: string) => {
  const E = `/v1/worktrees/${worktreeId}/editor`
  return {
    [`${E}/list?path=`]: { entries: [{ name: 'src', dir: true }] } satisfies EditorListing,
    [`${E}/read?path=${encodeURIComponent(path)}`]: { text: TEXT },
  }
}

async function expectEditorAt(path: string, line: number) {
  await waitFor(() => expect(screen.getByRole('textbox', { name: `Contents of ${path}` })).toBeTruthy())
  expect(screen.getByTitle('Editor').hasAttribute('data-active')).toBe(true)
  await waitFor(() => expect(codeEditor().selection().head).toBe(offset(line)))
}

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const CHANGES = '/v1/worktrees/w1/changes'

async function mountChanges() {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'changes' }))
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [],
    ...unchangedBranch(CHANGES),
    [CHANGES]: {
      files: [
        { path: 'src/a.ts', staged: null, unstaged: 'modified', additions: 1, deletions: 1 },
        { path: 'gone.ts', staged: null, unstaged: 'deleted', additions: 0, deletions: 1 },
        { path: 'src/b.ts', staged: 'modified', unstaged: 'modified', additions: 1, deletions: 1 },
      ],
    },
    [`${CHANGES}/diff?path=src%2Fa.ts`]: { diff: '@@ -2,3 +2,3 @@\n two\n-3\n+three\n four\n' },
    [`${CHANGES}/diff?path=gone.ts`]: { diff: '@@ -1 +0,0 @@\n-gone\n' },
    [`${CHANGES}/diff?path=src%2Fb.ts&staged=1`]: { diff: '@@ -2,3 +2,3 @@\n two\n-3\n+three\n four\n' },
    ['/v1/worktrees/w1/editor/working-line?path=src%2Fb.ts&line=3&from=index']: { line: 5 },
    ['/v1/worktrees/w1/editor/working-line?path=src%2Fb.ts&line=4&from=index']: { line: 6 },
    ...editorRoutes('w1', 'src/a.ts'),
    ...editorRoutes('w1', 'src/b.ts'),
  })
  render(() => <StaticServiceProvider client={fake.api}><AppProvider api={fake.api}><Shell /></AppProvider></StaticServiceProvider>)
  fireEvent.click(await screen.findByRole('tab', { name: 'Unstaged' }))
  return fake
}

test('Changes opens the selected file in the Editor at its first changed line', async () => {
  await mountChanges()
  fireEvent.click(await screen.findByText('a.ts'))
  await screen.findByText('+three')
  fireEvent.click(screen.getByRole('button', { name: 'Open in editor' }))
  await expectEditorAt('src/a.ts', 3)
})

test('Changes opens the file at a line whose number is clicked', async () => {
  await mountChanges()
  fireEvent.click(await screen.findByText('a.ts'))
  fireEvent.click(await screen.findByRole('button', { name: 'Open line 4 in editor' }))
  await expectEditorAt('src/a.ts', 4)
})

const stagedSection = () => waitFor(() => {
  const section = [...document.querySelectorAll<HTMLElement>('.changes-section')].find((s) => s.textContent?.includes('Staged'))
  if (!section) throw new Error('No staged section')
  return section
})

test('a staged line opens where the working tree has it now', async () => {
  await mountChanges()
  fireEvent.click(within(await stagedSection()).getByText('b.ts'))
  await screen.findByText('+three')
  fireEvent.click(screen.getByRole('button', { name: 'Open in editor' }))
  await expectEditorAt('src/b.ts', 5)
  fireEvent.click(screen.getByTitle('Changes'))
  fireEvent.click(within(await stagedSection()).getByText('b.ts'))
  fireEvent.click(await screen.findByRole('button', { name: 'Open line 4 in editor' }))
  await expectEditorAt('src/b.ts', 6)
})

test("Changes can't open a deleted file", async () => {
  await mountChanges()
  fireEvent.click(await screen.findByText('gone.ts'))
  await screen.findByText('-gone')
  expect((screen.getByRole('button', { name: 'Open in editor' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByRole('button', { name: /^Open line/ })).toBeNull()
})

const prSection = (path: string) => {
  const section = document.querySelector<HTMLElement>(`.pr-diff section[aria-label="${path}"]`)
  if (!section) throw new Error(`No diff for ${path}`)
  return section
}

test('the pull request diff opens a file in the Editor at its first changed line, or a clicked line', async () => {
  mountShell({
    ...filesRoute([prFile('src/a.ts', { patch: '@@ -1,3 +1,3 @@\n one\n two\n-3\n+three' }), prFile('old.ts', { status: 'removed', patch: '@@ -1 +0,0 @@\n-old' })]),
    ...editorRoutes('feature', 'src/a.ts'),
  }, { tool: 'pr' })
  const file = await waitFor(() => prSection('src/a.ts'))
  await within(file).findByText('+three')
  expect((within(prSection('old.ts')).getByRole('button', { name: 'Open in editor' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(within(file).getByRole('button', { name: 'Open in editor' }))
  await expectEditorAt('src/a.ts', 3)
  fireEvent.click(screen.getByTitle('Pull request'))
  fireEvent.click(await waitFor(() => within(prSection('src/a.ts')).getByRole('button', { name: 'Open line 2 in editor' })))
  await expectEditorAt('src/a.ts', 2)
})

test("the pull request diff opens a line where it is now, past the worktree's own commits and edits", async () => {
  const head = 'c'.repeat(40)
  mountShell({
    [PR_PATH]: pullDetail({ pull: { headSha: head } }),
    ...filesRoute([prFile('src/a.ts', { patch: '@@ -1,3 +1,3 @@\n one\n two\n-3\n+three' })]),
    ...editorRoutes('feature', 'src/a.ts'),
    [`/v1/worktrees/feature/editor/working-line?path=src%2Fa.ts&line=3&from=${head}`]: { line: 4 },
    [`/v1/worktrees/feature/editor/working-line?path=src%2Fa.ts&line=2&from=${head}`]: { line: 1 },
  }, { tool: 'pr' })
  const file = await waitFor(() => prSection('src/a.ts'))
  await within(file).findByText('+three')
  fireEvent.click(within(file).getByRole('button', { name: 'Open in editor' }))
  await expectEditorAt('src/a.ts', 4)
  fireEvent.click(screen.getByTitle('Pull request'))
  fireEvent.click(await waitFor(() => within(prSection('src/a.ts')).getByRole('button', { name: 'Open line 2 in editor' })))
  await expectEditorAt('src/a.ts', 1)
})
