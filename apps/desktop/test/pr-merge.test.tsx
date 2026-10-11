import { cleanup, fireEvent, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { coded, MERGE_SETTINGS_PATH, mergeSettings, openPr, PR_PATH, pullDetail } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const buttons = () => [...document.querySelectorAll('.pr-merge .g-button, .pr-overview > .pr-actions .g-button')].map((b) => b.textContent)
const button = (name: string) => screen.getByText(name, { selector: 'button' }) as HTMLButtonElement
const methods = () => [...(screen.getByLabelText('Merge method') as HTMLSelectElement).options].map((o) => o.textContent)
const reason = () => document.querySelector('.pr-merge-reason')?.textContent ?? null

test('an open, clean pull offers Merge with a method, Convert to draft and Close', async () => {
  const fake = await openPr()
  expect(buttons()).toEqual(['Merge', 'Convert to draft', 'Close'])
  expect((screen.getByLabelText('Merge method') as HTMLSelectElement).value).toBe('squash')
  fireEvent.change(screen.getByLabelText('Merge method'), { target: { value: 'rebase' } })
  fireEvent.click(button('Merge'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/merge`, body: { method: 'rebase' } }))
})

test('a draft offers Ready for review instead of Merge', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ pull: { draft: true } }) })
  expect(buttons()).toEqual(['Ready for review', 'Close'])
  fireEvent.click(button('Ready for review'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/draft`, body: { draft: false } }))
})

test('a blocked pull offers to enable auto-merge with the chosen method', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ pull: { mergeStateStatus: 'BLOCKED' } }) })
  expect(buttons()).toEqual(['Enable auto-merge (squash)', 'Convert to draft', 'Close'])
  fireEvent.change(screen.getByLabelText('Merge method'), { target: { value: 'merge' } })
  fireEvent.click(button('Enable auto-merge (merge commit)'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/auto-merge`, body: { method: 'merge' } }))
})

test('with auto-merge on, it can be turned off', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ pull: { autoMergeEnabled: true, mergeStateStatus: 'BLOCKED' } }) })
  expect(buttons()).toEqual(['Turn off auto-merge', 'Convert to draft', 'Close'])
  expect(screen.getByText('Merges on its own when checks pass.')).toBeTruthy()
  expect(screen.queryByLabelText('Merge method')).toBeNull()
  fireEvent.click(button('Turn off auto-merge'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${PR_PATH}/auto-merge` }))
})

test('conflicts disable Merge and list the conflicting files, which open in the diff', async () => {
  await openPr({
    [PR_PATH]: pullDetail({ pull: { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' } }),
    [`${PR_PATH}/conflicts?base=main`]: { available: true, files: ['src/a.ts', 'src/b.ts'] },
  })
  expect(button('Merge').disabled).toBe(true)
  expect(button('Merge').title).toBe('Resolve merge conflicts before merging')
  expect(screen.getByText('This branch has conflicts')).toBeTruthy()
  expect(await screen.findByText('src/b.ts')).toBeTruthy()
})

test("without a local checkout the conflicts can't be listed", async () => {
  await openPr({
    [PR_PATH]: pullDetail({ pull: { mergeable: 'CONFLICTING' } }),
    [`${PR_PATH}/conflicts?base=main`]: { available: false, files: [] },
  })
  expect(await screen.findByText('Map this repository to a local checkout to list the conflicting files.')).toBeTruthy()
})

test('Close asks twice', async () => {
  const fake = await openPr()
  fireEvent.click(button('Close'))
  expect(fake.calls.some((c) => c.path === `${PR_PATH}/close`)).toBe(false)
  fireEvent.click(button('Close pull request?'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/close`, body: undefined }))
})

test('a closed pull offers only Reopen', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ pull: { state: 'closed' } }) })
  expect(buttons()).toEqual(['Reopen'])
  fireEvent.click(button('Reopen'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/reopen`, body: undefined }))
})

test('Merge offers only the methods the repo allows, starting at the default', async () => {
  const fake = await openPr({ [MERGE_SETTINGS_PATH]: mergeSettings({ methods: ['merge', 'rebase'], defaultMethod: 'rebase' }) })
  await waitFor(() => expect(methods()).toEqual(['Create a merge commit', 'Rebase and merge']))
  expect((screen.getByLabelText('Merge method') as HTMLSelectElement).value).toBe('rebase')
  fireEvent.click(button('Merge'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/merge`, body: { method: 'rebase' } }))
})

test("without the repo's settings, every method is offered", async () => {
  await openPr({ [MERGE_SETTINGS_PATH]: coded('github_unavailable', 502) })
  expect(methods()).toEqual(['Create a merge commit', 'Squash and merge', 'Rebase and merge'])
  expect((screen.getByLabelText('Merge method') as HTMLSelectElement).value).toBe('merge')
})

test('each merge state that holds a merge back says why', async () => {
  const cases: Array<[string, string, boolean]> = [
    ['BLOCKED', "Required reviews or checks haven't passed.", false],
    ['DIRTY', 'This branch has conflicts to resolve before it can merge.', true],
    ['UNKNOWN', 'GitHub is still working out whether this can merge.', true],
  ]
  for (const [status, text, disabledMerge] of cases) {
    await openPr({ [PR_PATH]: pullDetail({ pull: { mergeStateStatus: status } }) })
    expect(reason()).toBe(text)
    if (disabledMerge) expect(button('Merge').disabled).toBe(true)
    cleanup()
    localStorage.clear()
  }
  await openPr({ [PR_PATH]: pullDetail({ pull: { draft: true, mergeStateStatus: 'DRAFT' } }) })
  expect(reason()).toBe("Drafts can't merge. Mark it ready for review first.")
})

test('optional checks failing warn but still allow Merge', async () => {
  await openPr({ [PR_PATH]: pullDetail({ pull: { mergeStateStatus: 'UNSTABLE' } }) })
  expect(reason()).toBe("Some checks are failing, but they aren't required. It can still merge.")
  expect(button('Merge').disabled).toBe(false)
})

test('a pull behind its base offers Update branch', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ pull: { mergeStateStatus: 'BEHIND' } }) })
  expect(reason()).toBe('This branch is behind main. Update it before merging.')
  expect(buttons()).toEqual(['Update branch', 'Enable auto-merge (squash)', 'Convert to draft', 'Close'])
  fireEvent.click(button('Update branch'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/update-branch`, body: undefined }))
})

test("auto-merge isn't offered on a repo that doesn't allow it", async () => {
  await openPr({ [PR_PATH]: pullDetail({ pull: { mergeStateStatus: 'BLOCKED' } }), [MERGE_SETTINGS_PATH]: mergeSettings({ autoMergeAllowed: false }) })
  await waitFor(() => expect(buttons()).toEqual(['Convert to draft', 'Close']))
})

test('a pull GitHub is still working out is read again until it knows', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const fake = await openPr({ [PR_PATH]: pullDetail({ pull: { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' } }) })
  const forced = () => fake.calls.filter((c) => c.path === `${PR_PATH}?force=1`).length
  expect(forced()).toBe(0)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(forced()).toBe(1)
  fake.routes[`${PR_PATH}?force=1`] = pullDetail()
  await vi.advanceTimersByTimeAsync(3_000)
  await waitFor(() => expect(reason()).toBeNull())
  const settled = forced()
  await vi.advanceTimersByTimeAsync(9_000)
  expect(forced()).toBe(settled)
})

test('a merged pull offers Delete branch and Archive worktree', async () => {
  const fake = await openPr({
    [PR_PATH]: pullDetail({ pull: { state: 'merged' } }),
    [`${PR_PATH}/branch`]: { name: 'feature', deletable: true },
  })
  await waitFor(() => expect(buttons()).toEqual(['Delete branch', 'Archive worktree']))
  fake.routes[`${PR_PATH}/branch`] = { name: 'feature', deletable: false }
  fireEvent.click(button('Delete branch'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${PR_PATH}/branch` }))
  await waitFor(() => expect(buttons()).toEqual(['Archive worktree']))
  fireEvent.click(button('Archive worktree'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/worktrees/feature/archive', body: {} }))
})

test("a merged pull whose branch can't be deleted offers only Archive worktree", async () => {
  await openPr({
    [PR_PATH]: pullDetail({ pull: { state: 'merged' } }),
    [`${PR_PATH}/branch`]: { name: 'feature', deletable: false },
  })
  await waitFor(() => expect(buttons()).toEqual(['Archive worktree']))
})

test('failed actions read as sentences, keeping GitHub prose, with Reconnect on reauth', async () => {
  const fake = await openPr({ [`POST ${PR_PATH}/merge`]: coded('head_moved', 409) })
  fireEvent.click(button('Merge'))
  expect(await screen.findByText('New commits arrived since you looked. Review them, then merge.')).toBeTruthy()

  fake.routes[`POST ${PR_PATH}/draft`] = coded('node_id_unknown', 409)
  fireEvent.click(button('Convert to draft'))
  expect(await screen.findByText("Gouda hasn't finished loading this pull request. Refresh it and try again.")).toBeTruthy()

  fake.routes[`POST ${PR_PATH}/merge`] = coded('not_mergeable', 409, 'At least 1 approving review is required.')
  fireEvent.click(button('Merge'))
  expect(await screen.findByText('At least 1 approving review is required.')).toBeTruthy()

  fake.routes[`POST ${PR_PATH}/merge`] = coded('reauth', 401)
  fireEvent.click(button('Merge'))
  fireEvent.click(await screen.findByText('Reconnect GitHub'))
  await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy())
})

test("a repo that doesn't allow auto-merge says so", async () => {
  await openPr({ [PR_PATH]: pullDetail({ pull: { mergeStateStatus: 'BLOCKED' } }), [`POST ${PR_PATH}/auto-merge`]: coded('auto_merge_not_allowed', 422) })
  fireEvent.click(button('Enable auto-merge (squash)'))
  expect(await screen.findByText("This repository doesn't allow auto-merge.")).toBeTruthy()
})
