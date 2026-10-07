import { cleanup, fireEvent, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { coded, openPr, PR_PATH, pullDetail } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const buttons = () => [...document.querySelectorAll('.pr-merge .g-button, .pr-overview > .pr-actions .g-button')].map((b) => b.textContent)
const button = (name: string) => screen.getByText(name, { selector: 'button' }) as HTMLButtonElement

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

test('a closed pull offers only Reopen; a merged one offers nothing', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ pull: { state: 'closed' } }) })
  expect(buttons()).toEqual(['Reopen'])
  fireEvent.click(button('Reopen'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/reopen`, body: undefined }))
  cleanup()
  localStorage.clear()
  await openPr({ [PR_PATH]: pullDetail({ pull: { state: 'merged' } }) })
  expect(buttons()).toEqual([])
})

test('failed actions read as sentences, keeping GitHub prose, with Reconnect on reauth', async () => {
  const fake = await openPr({ [`POST ${PR_PATH}/merge`]: coded('merge_failed', 409) })
  fireEvent.click(button('Merge'))
  expect(await screen.findByText("GitHub wouldn't merge this pull request. Check its reviews and checks.")).toBeTruthy()

  fake.routes[`POST ${PR_PATH}/draft`] = coded('node_id_unknown', 409)
  fireEvent.click(button('Convert to draft'))
  expect(await screen.findByText("Gouda hasn't finished loading this pull request. Refresh it and try again.")).toBeTruthy()

  fake.routes[`POST ${PR_PATH}/merge`] = coded('github_unavailable', 502, 'Head branch was modified.')
  fireEvent.click(button('Merge'))
  expect(await screen.findByText('Head branch was modified.')).toBeTruthy()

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
