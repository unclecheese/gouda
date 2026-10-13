import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { GitStatus, Worktree, WorktreeOrigin } from '@gouda/protocol/domain.ts'
import type { Branches, SwitchRequest } from '@gouda/plugin-changes/contract/changes.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { editorSession } from '@gouda/plugin-editor/client/session.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { mountShell } from './editor-support.tsx'
import { showUnstaged, unchangedBranch } from './changes-support.ts'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const base = '/v1/worktrees/w1/changes'
const clean: GitStatus = { branch: 'feature', head: 'c0ffee1', dirty: false, modified: 0, untracked: 0, ahead: 0, behind: 0, upstream: 'origin/feature', remote: 'origin', operation: null, conflicted: 0 }
const hour = 3_600_000
const listed: Branches = {
  current: 'feature',
  remotes: ['origin'],
  branches: [
    { name: 'feature', remote: null, updatedAt: Date.now() - hour },
    { name: 'newer', remote: null, updatedAt: Date.now() - 2 * hour },
    { name: 'main', remote: null, updatedAt: Date.now() - 3 * hour, worktree: { path: '/code/alpha', id: 'w2', name: 'Main' } },
    { name: 'older', remote: null, updatedAt: Date.now() - 4 * hour },
    { name: 'stray', remote: null, updatedAt: Date.now() - 5 * hour, worktree: { path: '/elsewhere/stray' } },
    { name: 'theirs', remote: 'origin', updatedAt: Date.now() - 6 * hour },
  ],
}

function setup(routes: Record<string, unknown> = {}, git: GitStatus = clean, origin?: WorktreeOrigin) {
  const fake = fakeApi({ ...unchangedBranch(base), [base]: { files: [] }, [`${base}/branches`]: listed, [`POST ${base}/switch`]: { status: clean, stashed: null }, ...routes })
  const switched: Array<[string, string | null]> = []
  const shown: string[] = []
  render(() => (
    <ChangesView
      api={fake.api}
      worktreeId="w1"
      projectId="p1"
      git={git}
      defaultBranch="main"
      onError={(e) => { throw e }}
      origin={origin}
      onSwitched={(branch, stashed) => switched.push([branch, stashed])}
      onGoToWorktree={(id) => shown.push(id)}
    />
  ))
  showUnstaged()
  return { ...fake, switched, shown }
}

const switches = (calls: Array<{ method: string; path: string; body?: unknown }>) =>
  calls.filter((c) => c.method === 'POST' && c.path === `${base}/switch`).map((c) => c.body as SwitchRequest)
const branchButton = () =>
  waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>('.changes-branch-button')
    if (!button) throw new Error('No branch button yet')
    return button
  })
const openPicker = async () => {
  const button = await branchButton()
  await waitFor(() => expect(button.disabled).toBe(false))
  fireEvent.click(button)
  return screen.findByRole('dialog', { name: 'Switch branch' })
}
const group = (picker: HTMLElement, name: string) => within(picker).getByRole('group', { name })
const names = (element: HTMLElement) => [...element.querySelectorAll('.changes-branch-row-name')].map((name) => name.textContent)
const rowButton = (picker: HTMLElement, name: string) => within(picker).getByText(name, { selector: '.changes-branch-row-name' }).closest('button') as HTMLButtonElement

test('the branch name opens a picker of local branches newest first, each remote’s, and those in another worktree', async () => {
  setup()
  const picker = await openPicker()
  await waitFor(() => expect(names(group(picker, 'Local'))).toEqual(['newer', 'older']))
  expect(names(group(picker, 'origin'))).toEqual(['theirs'])
  expect(names(group(picker, 'In another worktree'))).toEqual(['main', 'stray'])
  expect(within(group(picker, 'In another worktree')).getByText('Go to Main')).toBeTruthy()
  expect(rowButton(picker, 'stray').disabled).toBe(true)

  fireEvent.input(within(picker).getByRole('textbox', { name: 'Filter branches' }), { target: { value: 'old' } })
  expect(names(picker)).toEqual(['older'])
  expect(within(picker).queryByRole('group', { name: 'origin' })).toBeNull()

  fireEvent.keyDown(window, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Switch branch' })).toBeNull()
})

test('picking a local branch switches to it, and a remote’s tracks that remote', async () => {
  const { calls, switched } = setup()
  fireEvent.click(rowButton(await openPicker(), 'older'))
  await waitFor(() => expect(switched).toEqual([['older', null]]))
  expect(screen.queryByRole('dialog', { name: 'Switch branch' })).toBeNull()

  const picker = await openPicker()
  await waitFor(() => expect(names(group(picker, 'origin'))).toEqual(['theirs']))
  fireEvent.click(rowButton(picker, 'theirs'))
  await waitFor(() => expect(switches(calls)).toEqual([{ branch: 'older' }, { branch: 'theirs', remote: 'origin' }]))
})

test('each remote’s branches get their own group, in the order listed, which puts the base remote first', async () => {
  const forked: Branches = {
    ...listed,
    remotes: ['upstream', 'origin'],
    branches: [
      ...listed.branches,
      { name: 'shared', remote: 'origin', updatedAt: Date.now() - 7 * hour },
      { name: 'shared', remote: 'upstream', updatedAt: Date.now() - 8 * hour },
      { name: 'release', remote: 'upstream', updatedAt: Date.now() - 9 * hour },
    ],
  }
  const { calls } = setup({ [`${base}/branches`]: forked })
  const picker = await openPicker()

  await waitFor(() => expect(names(group(picker, 'upstream'))).toEqual(['shared', 'release']))
  expect(names(group(picker, 'origin'))).toEqual(['theirs', 'shared'])
  const labels = [...picker.querySelectorAll('[role="group"]')].map((g) => g.getAttribute('aria-label'))
  expect(labels).toEqual(['Local', 'upstream', 'origin', 'In another worktree'])

  fireEvent.click(within(group(picker, 'upstream')).getByText('shared').closest('button')!)
  await waitFor(() => expect(switches(calls)).toEqual([{ branch: 'shared', remote: 'upstream' }]))
})

test('a branch in another worktree goes there instead, and a free one can open in a new worktree', async () => {
  const { calls, shown } = setup({ 'POST /v1/projects/p1/worktrees': { id: 'w3' } })
  let picker = await openPicker()
  await waitFor(() => expect(names(group(picker, 'Local'))).toEqual(['newer', 'older']))
  fireEvent.click(rowButton(picker, 'main'))
  expect(shown).toEqual(['w2'])
  expect(screen.queryByRole('dialog', { name: 'Switch branch' })).toBeNull()

  picker = await openPicker()
  await waitFor(() => expect(names(group(picker, 'Local'))).toEqual(['newer', 'older']))
  fireEvent.click(within(picker).getByRole('button', { name: 'Open older in a new worktree' }))
  await waitFor(() => expect(shown).toEqual(['w2', 'w3']))
  expect(calls.filter((c) => c.method === 'POST' && c.path === '/v1/projects/p1/worktrees').map((c) => c.body)).toEqual([{ kind: 'branch', branch: 'older' }])
  expect(switches(calls)).toEqual([])
})

test('Create branch starts one from here, or from the base picked, named from the filter', async () => {
  const { calls } = setup()
  let picker = await openPicker()
  fireEvent.input(within(picker).getByRole('textbox', { name: 'Filter branches' }), { target: { value: 'new-thing' } })
  fireEvent.click(within(picker).getByRole('button', { name: 'Create branch new-thing…' }))
  const name = within(picker).getByRole('textbox', { name: 'New branch name' }) as HTMLInputElement
  expect(name.value).toBe('new-thing')
  await waitFor(() => expect(within(picker).getByRole('option', { name: 'From origin/theirs' })).toBeTruthy())
  fireEvent.change(within(picker).getByRole('combobox', { name: 'Start from' }), { target: { value: 'older' } })
  fireEvent.click(within(picker).getByRole('button', { name: 'create and switch' }))
  await waitFor(() => expect(switches(calls)).toEqual([{ branch: 'new-thing', create: { base: 'older' } }]))

  picker = await openPicker()
  fireEvent.click(within(picker).getByRole('button', { name: 'Create branch…' }))
  fireEvent.input(within(picker).getByRole('textbox', { name: 'New branch name' }), { target: { value: 'spike' } })
  fireEvent.submit(within(picker).getByRole('textbox', { name: 'New branch name' }).closest('form')!)
  await waitFor(() => expect(switches(calls)).toEqual([{ branch: 'new-thing', create: { base: 'older' } }, { branch: 'spike', create: {} }]))
})

test('changes the switch would overwrite offer Stash and switch, which stashes and switches without popping', async () => {
  const dirty = new ApiError(409, 'switch_dirty', 'Switching would overwrite uncommitted changes.')
  const { calls, switched } = setup({
    [`POST ${base}/switch`]: (body: SwitchRequest) => {
      if (!body.stash) throw dirty
      return { status: clean, stashed: 'abc123' }
    },
  })
  fireEvent.click(rowButton(await openPicker(), 'older'))
  const prompt = await screen.findByRole('alertdialog', { name: 'Stash and switch?' })
  expect(prompt.textContent).toContain('Switching would overwrite uncommitted changes.')
  expect(switched).toEqual([])

  fireEvent.click(within(prompt).getByRole('button', { name: 'stash and switch' }))
  await waitFor(() => expect(switched).toEqual([['older', 'abc123']]))
  expect(switches(calls)).toEqual([{ branch: 'older' }, { branch: 'older', stash: true }])
  expect(screen.queryByRole('alertdialog', { name: 'Stash and switch?' })).toBeNull()
  expect(calls.filter((c) => c.method === 'POST' && /stashes\/.*\/pop$/.test(c.path))).toEqual([])

  fireEvent.click(rowButton(await openPicker(), 'newer'))
  fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Stash and switch?' })).getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('alertdialog', { name: 'Stash and switch?' })).toBeNull()
  expect(switches(calls)).toHaveLength(3)
})

test('a switch while Claude works asks first, and a forced one keeps its force through Stash and switch', async () => {
  const { calls, switched } = setup({
    [`POST ${base}/switch`]: (body: SwitchRequest) => {
      if (!body.force) throw new ApiError(409, 'worktree_busy', 'Claude is working in this worktree.')
      if (!body.stash) throw new ApiError(409, 'switch_dirty', 'Switching would overwrite uncommitted changes.')
      return { status: clean, stashed: 'abc123' }
    },
  })
  fireEvent.click(rowButton(await openPicker(), 'older'))
  const held = await screen.findByRole('alertdialog', { name: 'Switch anyway?' })
  expect(held.textContent).toContain('Claude is working in this worktree.')
  fireEvent.click(within(held).getByRole('button', { name: 'Switch anyway' }))
  fireEvent.click(within(await screen.findByRole('alertdialog', { name: 'Stash and switch?' })).getByRole('button', { name: 'stash and switch' }))
  await waitFor(() => expect(switched).toEqual([['older', 'abc123']]))
  expect(switches(calls)).toEqual([{ branch: 'older' }, { branch: 'older', force: true }, { branch: 'older', stash: true, force: true }])
})

test('a branch checked out elsewhere since the picker loaded says where, with Go to', async () => {
  const { shown } = setup({ [`POST ${base}/switch`]: new ApiError(409, 'branch_in_use', 'older is checked out in Other.', { worktree: { path: '/code/other', id: 'w9', name: 'Other' } }) })
  fireEvent.click(rowButton(await openPicker(), 'older'))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('older is checked out in Other.')
  fireEvent.click(within(alert).getByRole('button', { name: 'Go to Other' }))
  expect(shown).toEqual(['w9'])
})

test('the branch name can’t switch mid-rebase, or in a worktree a workflow made, and says why', async () => {
  setup({}, { ...clean, operation: 'rebase' })
  const rebasing = await branchButton()
  expect(rebasing.disabled).toBe(true)
  expect(rebasing.title).toMatch(/rebase is in progress/i)
  cleanup()

  setup({}, clean, { kind: 'workflow', runId: 'r1', stepId: 's1' })
  const owned = await branchButton()
  expect(owned.disabled).toBe(true)
  expect(owned.title).toBe('A workflow or a schedule made this worktree, so it stays on its branch.')
})

const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'feature', branch: 'feature', path: '/code/alpha.worktrees/feature', isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

function shell(order: string[] = []) {
  return mountShell({
    '/v1/worktrees': [worktree], '/v1/git/status': { w1: clean },
    [base]: { files: [] },
    [`${base}/branches`]: listed,
    [`POST ${base}/switch`]: (body: SwitchRequest) => {
      order.push(`switch ${body.branch}`)
      return { status: clean, stashed: null }
    },
  })
}

test('the worktree’s unsaved editor files are saved before the switch', async () => {
  localStorage.setItem('gouda.ui', JSON.stringify({ tool: 'changes' }))
  const order: string[] = []
  const fake = shell(order)
  const document = editorSession(fake.api, 'w1').pool.open('src/a.ts', { text: 'one\n', path: 'src/a.ts', save: async (text) => void order.push(`save ${text.trim()}`) })
  document.replace('two\n')
  expect(document.dirty()).toBe(true)

  fireEvent.click(rowButton(await openPicker(), 'older'))

  expect(await screen.findByText('Switched to older.')).toBeTruthy()
  expect(order).toEqual(['save two', 'switch older'])
})

test('Switch branch… in the palette opens the Changes tool’s branch picker', async () => {
  shell()
  await waitFor(() => expect(document.querySelector('.main-title')).toBeTruthy())
  fireEvent.click(screen.getByTitle('Jump to…'))
  const input = (await screen.findByRole('combobox', { name: 'Command' })) as HTMLInputElement
  fireEvent.input(input, { target: { value: 'Switch branch' } })
  await waitFor(() => expect(screen.getByRole('option', { name: /Switch branch…/ })).toBeTruthy())
  fireEvent.keyDown(input, { key: 'Enter' })

  const picker = await screen.findByRole('dialog', { name: 'Switch branch' })
  await waitFor(() => expect(names(group(picker, 'Local'))).toEqual(['newer', 'older']))
})
