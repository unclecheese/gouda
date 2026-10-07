import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { openPr, PR_PATH, pullDetail, section } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const REPO = '/v1/github/repos/acme/widgets'

test('labels show as coloured chips that can be removed, or "No labels"', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ labels: [{ name: 'bug', color: 'd73a4a' }, { name: 'ui', color: null }] }) })
  const fold = section('Labels')!
  expect(within(fold).getByLabelText('Labels').textContent).toBe('bugui')
  expect((within(fold).getByText('bug').closest('.g-chip') as HTMLElement).style.getPropertyValue('--chip-colour')).toBe('#d73a4a')
  fireEvent.click(within(fold).getByLabelText('Remove bug'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${PR_PATH}/labels/bug` }))
  cleanup()
  localStorage.clear()
  await openPr()
  expect(within(section('Labels')!).getByText('No labels')).toBeTruthy()
})

test("Add label… picks from the repo's labels, leaving out assigned ones", async () => {
  const fake = await openPr({
    [PR_PATH]: pullDetail({ labels: [{ name: 'bug', color: 'd73a4a' }] }),
    [`${REPO}/labels`]: [{ name: 'bug', color: 'd73a4a' }, { name: 'docs', color: '0075ca' }, { name: 'ui', color: '0e8a16' }],
  })
  const fold = section('Labels')!
  fireEvent.click(within(fold).getByText('Add label…'))
  await waitFor(() => expect(within(fold).getAllByRole('option').map((o) => o.textContent)).toEqual(['docs', 'ui']))
  fireEvent.input(within(fold).getByLabelText('Filter labels…'), { target: { value: 'U' } })
  expect(within(fold).getAllByRole('option').map((o) => o.textContent)).toEqual(['ui'])
  fireEvent.click(within(fold).getByRole('option'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/labels`, body: { name: 'ui' } }))
  expect(within(fold).queryByRole('option')).toBeNull()
})

test('reviewers show as avatar chips, and Request review… picks from mentionable users', async () => {
  const fake = await openPr({
    [PR_PATH]: pullDetail({ requestedReviewers: ['ana'] }),
    [`${REPO}/mentionable`]: ['ana', 'bo', 'cy'],
  })
  const fold = section('Reviewers')!
  expect(within(fold).getByLabelText('Requested reviewers').querySelector('img')).not.toBeNull()
  fireEvent.click(within(fold).getByLabelText('Remove ana'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'DELETE', path: `${PR_PATH}/requested-reviewers/ana` }))

  fireEvent.click(within(fold).getByText('Request review…'))
  await waitFor(() => expect(within(fold).getAllByRole('option').map((o) => o.textContent)).toEqual(['bo', 'cy']))
  fireEvent.click(within(fold).getByText('cy'))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/requested-reviewers`, body: { login: 'cy' } }))
})

test('no reviewers says so', async () => {
  await openPr()
  expect(within(section('Reviewers')!).getByText('No reviewers')).toBeTruthy()
  expect(screen.getByText('Request review…')).toBeTruthy()
})
