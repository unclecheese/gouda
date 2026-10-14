import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import type { GitStatus, ProjectRemotes, WorktreeOrigin } from '@gouda/protocol/domain.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'

const clean: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'fork/feature', remote: 'fork', operation: null, conflicted: 0 }

const remotes: ProjectRemotes = {
  base: 'upstream',
  remotes: [
    { name: 'origin', url: 'git@github.com:me/widgets.git', githubRepo: 'me/widgets' },
    { name: 'fork', url: 'git@github.com:pat/widgets.git', githubRepo: 'pat/widgets' },
    { name: 'upstream', url: 'https://github.com/acme/widgets.git', githubRepo: 'acme/widgets' },
  ],
}

function setup(git: Partial<GitStatus> = {}, origin?: WorktreeOrigin) {
  const fake = fakeApi({
    ...unchangedBranch(base),
    [base]: { files: [] },
    '/v1/projects/p1/remotes': remotes,
    [`POST ${base}/push`]: { status: clean },
    [`POST ${base}/fetch`]: { status: clean },
  })
  const onPushed = vi.fn()
  render(() => (
    <ChangesView
      api={fake.api}
      worktreeId="w1"
      projectId="p1"
      git={{ ...clean, ...git }}
      defaultBranch="main"
      baseRemote="upstream"
      origin={origin}
      onError={(e) => { throw e }}
      onPushed={onPushed}
    />
  ))
  showUnstaged()
  return { ...fake, onPushed }
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const menuItems = () => [...screen.getByRole('menu').querySelectorAll('[role=menuitem]')] as HTMLButtonElement[]
const item = (label: string) => menuItems().find((each) => each.textContent === label)!
const openMenu = async () => {
  await waitFor(() => expect(button('Remote actions').disabled).toBe(false))
  fireEvent.click(button('Remote actions'))
}

test('the bar names a push remote that isn’t origin, and the actions and copy name it too', async () => {
  setup({ ahead: 2 })
  expect(await screen.findByText('2 ahead · fork')).toBeTruthy()
  expect(screen.getByTitle('Against fork/feature')).toBeTruthy()
  await waitFor(() => expect(button('Push').disabled).toBe(false))
  expect(button('Push').title).toBe('git push --set-upstream fork HEAD:feature')
  await openMenu()
  expect(item('Fetch').title).toBe('git fetch --multiple fork upstream')
  expect(item('Pull').title).toBe('git fetch fork && git merge --ff-only fork/feature')
})

test('a branch the push remote has no copy of says which remote, and Publish pushes there', async () => {
  setup({ upstream: null })
  expect(await screen.findByText('Not pushed · fork')).toBeTruthy()
  await waitFor(() => expect(button('Publish').disabled).toBe(false))
  expect(button('Publish').title).toBe('git push --set-upstream fork HEAD:feature')
  await openMenu()
  expect(item('Pull').title).toBe('fork has no copy of this branch yet.')
})

test('the bar leaves origin unnamed', async () => {
  setup({ remote: 'origin', upstream: 'origin/feature', ahead: 1 })
  expect(await screen.findByText('1 ahead')).toBeTruthy()
})

test('Push to… lists the remotes, and choosing one pushes there', async () => {
  const { calls, onPushed } = setup({ ahead: 1 })
  await openMenu()
  fireEvent.click(item('Push to…'))

  await waitFor(() => expect(menuItems().map((each) => each.textContent)).toEqual(['origin', 'fork', 'upstream']))
  expect(item('upstream').title).toBe('git push --set-upstream upstream HEAD:feature && git config branch.feature.pushRemote upstream')
  fireEvent.click(item('upstream'))

  await waitFor(() => expect(onPushed).toHaveBeenCalled())
  expect(calls).toContainEqual({ method: 'POST', path: `${base}/push`, body: { remote: 'upstream' } })
})

test('Fetch all remotes fetches every remote, apart from Fetch', async () => {
  const { calls } = setup()
  await openMenu()
  expect(item('Fetch all remotes').title).toBe('git fetch --all --prune')
  fireEvent.click(item('Fetch all remotes'))

  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: `${base}/fetch`, body: { all: true } }))
})

test('a fork’s pull request checked out read-only offers no push, and says why', async () => {
  const reason = '#8 comes from a fork, so this worktree is read-only: Gouda can’t push to the fork’s branch.'
  setup({ branch: 'pr/8', upstream: null, ahead: 1, remote: 'upstream' }, { kind: 'pull', number: 8, fork: true })

  expect((await screen.findByText('Read-only')).title).toBe(reason)
  expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull()
  await waitFor(() => expect(button('Fetch').disabled).toBe(false))
  await openMenu()
  for (const label of ['Push', 'Push to…', 'Force push']) expect([item(label).disabled, item(label).title]).toEqual([true, reason])
})
