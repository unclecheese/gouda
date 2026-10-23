import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import type { MeasuredBranch, ProjectStacks, StackMeasureRun, StackMeasureSettings } from '@gouda/plugin-github/contract.ts'
import type { Badge } from '@gouda/plugin-badges/contract.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => localStorage.clear())
afterEach(cleanup)

const worktree = (id: string, branch: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId: 'p1', name: id, branch, path: `/code/${id}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0, ...extra,
})
const pull = (number: number, headBranch: string): PullRequest => ({
  number, title: `Pull ${number}`, url: `https://github.com/acme/widgets/pull/${number}`, state: 'open', headBranch, updatedAt: 0, author: 'octocat', mine: true, review: null,
})
const STACKS: ProjectStacks = {
  p1: [{ id: 's1', trunk: 'main', members: [{ branch: 'stack/one', pr: 5, merged: false }, { branch: 'stack/two', pr: 6, merged: false }, { branch: 'feature', pr: 7, merged: false }] }],
}
const SETTINGS: StackMeasureSettings = { command: 'time-it {url}', unit: 'ms', samples: 2, badgeId: 'b1' }
const branch = (name: string, pr: number, samples: number[], median: number | null, error: string | null = null): MeasuredBranch => ({ branch: name, pr, url: null, samples, median, error })
const run = (state: StackMeasureRun['state'], branches: MeasuredBranch[]): StackMeasureRun => ({
  id: 'r1', projectId: 'p1', stackId: 's1', worktreeId: 'feature', startedAt: Date.UTC(2026, 9, 23, 1, 30), finishedAt: null, state, command: SETTINGS.command, unit: 'ms', samples: 2, against: 'Review App', branches,
})
const badge = (id: string, label: string, linkKind: Badge['linkKind']): Badge => ({ id, label, shows: 'all', linkKind, link: 'https://x', check: 'none', checkCommand: '', actions: [] })
const ROUTES = {
  '/v1/worktrees': [worktree('feature', 'feature', { prNumber: 7 }), worktree('lower', 'stack/two', { prNumber: 6 })],
  '/v1/github/prs': { feature: pull(7, 'feature'), lower: pull(6, 'stack/two') },
  '/v1/github/stacks': STACKS,
  '/v1/projects/p1/stack-measure': SETTINGS,
  '/v1/worktrees/feature/stack/measures': [],
  '/v1/projects/p1/badges': { badges: [badge('b1', 'Review App', 'command'), badge('b2', 'Docs', 'none')] },
  '/v1/worktrees/feature/badges/b1/state': { url: null, up: null, detail: null },
  '/v1/worktrees/feature/badges/b2/state': { url: null, up: null, detail: null },
}

async function openMeasure(routes: Record<string, unknown> = {}) {
  const fake = mountShell({ ...ROUTES, ...routes })
  fireEvent.click(await screen.findByRole('button', { name: 'Stack of 3' }))
  fireEvent.click(screen.getByRole('button', { name: 'Measure across the stack…' }))
  return { ...fake, dialog: within(await screen.findByRole('dialog', { name: 'Measure across the stack' })) }
}

const columns = () => [...document.querySelectorAll('.measure-column')].map((el) => [el.getAttribute('aria-label'), el.hasAttribute('data-picked')])

test('Measure runs the command across the stack, fills the chart in as samples arrive, and picks out the biggest move', async () => {
  const { dialog, calls, emit } = await openMeasure({ 'POST /v1/worktrees/feature/stack/measure': run('running', [branch('stack/one', 5, [], null), branch('stack/two', 6, [], null), branch('feature', 7, [], null)]) })
  expect(dialog.getByText('time-it {url}')).toBeTruthy()

  fireEvent.click(dialog.getByRole('button', { name: 'Measure' }))
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({ method: 'POST', path: '/v1/worktrees/feature/stack/measure' })))
  await dialog.findByRole('button', { name: 'Stop' })
  emit('github:stack-measure', run('running', [branch('stack/one', 5, [120], 120), branch('stack/two', 6, [125], 125), branch('feature', 7, [], null)]))
  await waitFor(() => expect(document.querySelector('.measure-status')?.textContent).toBe('Measuring… 2 of 6 samples, against Review App'))

  emit('github:stack-measure', run('done', [branch('stack/one', 5, [118, 122], 120), branch('stack/two', 6, [125, 125], 125), branch('feature', 7, [400, 420], 410)]))
  await dialog.findByRole('button', { name: 'Measure again' })
  expect(columns()).toEqual([
    ['stack/one: median 120 ms', false],
    ['stack/two: median 125 ms, +5 on stack/one', false],
    ['feature: median 410 ms, +285 on stack/two', true],
  ])
  const rows = within(dialog.getByRole('table')).getAllByRole('row').map((row) => row.textContent)
  expect(rows.slice(1)).toEqual(['#5 stack/one120118–1222', '#6 stack/two125+5 (+4.17%)1252', '#7 feature410+285 (+228%)400–4202'])
})

test('a branch that couldn’t be measured says why in the table', async () => {
  const { dialog } = await openMeasure({
    '/v1/worktrees/feature/stack/measures': [run('done', [branch('stack/one', 5, [100], 100), branch('stack/two', 6, [], null, 'Review App has no link here.'), branch('feature', 7, [90], 90)])],
  })
  await dialog.findByRole('button', { name: 'Measure again' })
  expect(within(dialog.getByRole('table')).getByText('Review App has no link here.')).toBeTruthy()
  expect(columns()).toEqual([['stack/one: median 100 ms', false], ['stack/two: Review App has no link here.', false], ['feature: median 90 ms, -10 on stack/one', false]])
})

test('without a measure command it offers to set one up, on the Stacks page, which saves what’s entered', async () => {
  const { dialog, calls } = await openMeasure({ '/v1/projects/p1/stack-measure': { command: '', unit: 'ms', samples: 5, badgeId: null }, 'PUT /v1/projects/p1/stack-measure': SETTINGS })
  fireEvent.click(await dialog.findByRole('button', { name: 'Set one up…' }))

  const settings = within(await screen.findByRole('dialog', { name: 'Project settings' }))
  const against = (await settings.findByLabelText('Against')) as HTMLSelectElement
  await waitFor(() => expect([...against.options].map((o) => o.textContent)).toEqual(['Nothing', 'Review App']))
  fireEvent.input(settings.getByLabelText('Measure command'), { target: { value: 'time-it {url}' } })
  fireEvent.change(against, { target: { value: 'b1' } })
  fireEvent.input(settings.getByLabelText('Samples of each branch'), { target: { value: '2' } })
  fireEvent.click(settings.getByRole('button', { name: 'save' }))

  await waitFor(() => expect(calls).toContainEqual({ method: 'PUT', path: '/v1/projects/p1/stack-measure', body: SETTINGS }))
})
