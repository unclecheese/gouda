import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { PlanLimit } from '@gouda/plugin-agents/contract/limits.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(cleanup)

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'main', branch: 'main', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}
const limit = (extra: Partial<PlanLimit>): PlanLimit => ({
  window: 'five_hour', status: 'allowed', utilization: null, resetsAt: Date.now() + (2 * 60 + 5) * 60_000 + 30_000, at: Date.now(), ...extra,
})

function mount(limits: PlanLimit[], available = true) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/usage/limits': { available, limits },
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  return fake
}

const meter = () => document.querySelector<HTMLElement>('.usage')!
const header = () => document.querySelector<HTMLElement>('.main-header')

test('the meter shows the five-hour window and when it resets', async () => {
  mount([limit({ window: 'seven_day', utilization: 10 }), limit({ utilization: 42, status: 'allowed_warning' })])
  await waitFor(() => expect(meter().textContent).toContain('42%'))
  expect(meter().textContent).toContain('↻ 2h 5m')
  expect(meter().dataset.status).toBe('allowed_warning')
  expect(meter().querySelectorAll('.usage-segments [data-on]')).toHaveLength(4)
  expect(meter().title).toContain('7-day: 10% used')
})

test('the meter fills in when Claude reports usage', async () => {
  const fake = mount([])
  await waitFor(() => expect(meter()).toBeTruthy())
  expect(meter().textContent).toContain('—')
  fake.emit('agents:limits', { available: true, limits: [limit({ utilization: 70 })] })
  await waitFor(() => expect(meter().textContent).toContain('70%'))
})

test('a window that has reset shows no figure', async () => {
  mount([limit({ utilization: 90, status: 'rejected', resetsAt: Date.now() - 1000 })])
  await waitFor(() => expect(meter()).toBeTruthy())
  expect(meter().textContent).not.toContain('90%')
  expect(meter().dataset.status).toBe('allowed')
})

test('a window without a percentage shows its status in place of the bars', async () => {
  mount([limit({ status: 'allowed' })])
  await waitFor(() => expect(meter().textContent).toContain('ok'))
  expect(meter().textContent).not.toContain('—')
  expect(meter().querySelector('.usage-segments')).toBeNull()
})

test('a window near or at its limit says so when Claude gives no percentage', async () => {
  const fake = mount([limit({ status: 'allowed_warning' })])
  await waitFor(() => expect(meter().textContent).toContain('near limit'))
  fake.emit('agents:limits', { available: true, limits: [limit({ status: 'rejected' })] })
  await waitFor(() => expect(meter().textContent).toContain('limit reached'))
})

test('a window at or past 100% shows as limit reached, whatever its status says', async () => {
  mount([limit({ utilization: 100, status: 'allowed' }), limit({ window: 'seven_day', utilization: 103, status: 'allowed_warning' })])
  await waitFor(() => expect(meter().textContent).toContain('100%'))
  expect(meter().dataset.status).toBe('rejected')
  expect(meter().title).toContain('7-day: 103% used')
})

test('the tooltip lists every window with its percentage or status and when it resets', async () => {
  mount([
    limit({ utilization: 42 }),
    limit({ window: 'seven_day', utilization: 7, resetsAt: Date.now() + 3 * 24 * 60 * 60_000 + 30_000 }),
    limit({ window: 'seven_day_sonnet', status: 'allowed_warning', resetsAt: null }),
  ])
  await waitFor(() => expect(meter().textContent).toContain('42%'))
  expect(meter().title.split('\n')).toEqual(['5-hour: 42% used, resets in 2h 5m', '7-day: 7% used, resets in 3d 0h', '7-day Sonnet: near limit'])
})

test('the meter is hidden where plan limits don’t apply', async () => {
  mount([], false)
  await waitFor(() => expect(header()).toBeTruthy())
  expect(document.querySelector('.usage')).toBeNull()
})

test('new sessions start from the tab strip, not the header', async () => {
  mount([])
  await waitFor(() => expect(meter()).toBeTruthy())
  expect(document.querySelector('.main-header [title^="New session"]')).toBeNull()
})
