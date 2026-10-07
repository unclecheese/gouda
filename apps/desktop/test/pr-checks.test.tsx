import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { openPr, PR_PATH, pullDetail, section } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const ACTIONS = '/v1/github/repos/acme/widgets/actions'
const checks = [
  { name: 'test', status: 'FAILURE', url: 'https://ci/test', runId: 55 },
  { name: 'lint', status: 'IN_PROGRESS', url: null, runId: null },
  { name: 'deploy', status: 'SUCCESS', url: null, runId: null },
]
const ts = (s: string) => `2026-10-01T00:00:00.000Z ${s}`

test('each check shows its dot and status word, and the section its rollup', async () => {
  await openPr({ [PR_PATH]: pullDetail({ checks }) })
  const fold = section('Checks')!
  const rows = [...fold.querySelectorAll('.pr-check')].map((r) => r.querySelector('.pr-row')!.textContent)
  expect(rows).toEqual(['testFailed', 'lintRunning', 'deployPassed'])
  expect(fold.querySelector('.g-fold-head .g-status-dot')!.hasAttribute('data-mixed')).toBe(true)
})

test('a pull without checks has no Checks section', async () => {
  await openPr()
  expect(section('Checks')).toBeNull()
})

test('Re-run re-runs the failed jobs and says it is queued', async () => {
  const fake = await openPr({ [PR_PATH]: pullDetail({ checks }) })
  const fold = section('Checks')!
  expect(within(fold).getAllByText('Re-run')).toHaveLength(1)
  fireEvent.click(within(fold).getByText('Re-run'))
  expect(await within(fold).findByText('Re-run queued')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'POST', path: `${PR_PATH}/runs/55/rerun`, body: undefined })
})

test("a check's job view opens failed steps, with each step's log cut from one fetch", async () => {
  const open = vi.spyOn(window, 'open').mockImplementation(() => null)
  const fake = await openPr({
    [PR_PATH]: pullDetail({ checks }),
    [`${ACTIONS}/runs/55/jobs`]: { jobs: [{ id: 900, name: 'test', status: 'completed', conclusion: 'failure', steps: [
      { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' },
      { number: 2, name: 'Run tests', status: 'completed', conclusion: 'failure' },
    ] }] },
    [`${ACTIONS}/jobs/900/logs`]: { text: [ts('##[group]Set up job'), ts('ready'), ts('##[endgroup]'), ts('##[group]Run tests'), ts('boom'), ts('##[endgroup]')].join('\n') },
  })
  fireEvent.click(within(section('Checks')!).getByText('test'))
  const dialog = await screen.findByRole('dialog', { name: 'test' })
  const log = await within(dialog).findByLabelText('Run tests log')
  expect(log.textContent).toBe('##[group]Run tests\nboom\n##[endgroup]')
  expect(within(dialog).queryByLabelText('Set up job log')).toBeNull()
  fireEvent.click(within(dialog).getByText('Set up job'))
  expect(within(dialog).getByLabelText('Set up job log').textContent).toBe('##[group]Set up job\nready\n##[endgroup]')
  expect(fake.calls.filter((c) => c.path === `${ACTIONS}/jobs/900/logs`)).toHaveLength(1)
  fireEvent.click(within(dialog).getByText('Open on GitHub'))
  await waitFor(() => expect(open).toHaveBeenCalledWith('https://ci/test', '_blank', 'noopener'))
  fireEvent.click(within(dialog).getByText('Close'))
  expect(screen.queryByRole('dialog')).toBeNull()
})
