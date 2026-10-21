import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Badge, BadgeState, ProjectBadges } from '@gouda/plugin-badges/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const REVIEW: Badge = {
  id: 'review', label: 'Review app', shows: 'pr', linkKind: 'url', link: 'https://app-pr-{pr_number}.test', check: 'link', checkCommand: '',
  actions: [{ id: 'restart', label: 'Restart', command: 'heroku ps:restart' }],
}
const DOCS: Badge = { id: 'docs', label: 'Docs', shows: 'all', linkKind: 'url', link: 'https://docs.test', check: 'none', checkCommand: '', actions: [] }
const BADGES = '/v1/projects/p1/badges'
const stateOf = (worktree: string, badge: string) => `/v1/worktrees/${worktree}/badges/${badge}/state`
const up: BadgeState = { url: 'https://app-pr-7.test', up: true, detail: 'It answered 200.' }
const down: BadgeState = { url: 'https://app-pr-7.test', up: false, detail: 'It answered 404.' }
const docs: BadgeState = { url: 'https://docs.test', up: null, detail: null }

const find = <T,>(query: () => T | null | undefined) =>
  waitFor(() => {
    const found = query()
    expect(found).toBeTruthy()
    return found!
  })
const header = () => document.querySelector<HTMLElement>('.main-header-right')!
const openWorktree = async (name: string) =>
  fireEvent.click(await find(() => [...document.querySelectorAll<HTMLElement>('.wt-row')].find((row) => row.querySelector('.wt-name')?.textContent === name)))
const pills = () => within(header()).queryAllByRole('button').map((button) => button.getAttribute('aria-label'))

test('the title bar shows the project’s badges, those for pull requests only with one, and a badge opens its link', async () => {
  const opened = vi.spyOn(window, 'open').mockReturnValue(null)
  const fake = mountShell({
    [BADGES]: { badges: [REVIEW, DOCS] } satisfies ProjectBadges,
    [stateOf('feature', 'review')]: up,
    [stateOf('feature', 'docs')]: docs,
    [stateOf('lonely', 'docs')]: docs,
  })

  await openWorktree('feature')
  await waitFor(() => expect(pills()).toEqual(expect.arrayContaining(['Review app: up', 'Review app actions', 'Docs'])))
  fireEvent.click(within(header()).getByRole('button', { name: 'Review app: up' }))
  expect(opened).toHaveBeenCalledWith('https://app-pr-7.test', '_blank', 'noopener')

  await openWorktree('lonely')
  await waitFor(() => expect(within(header()).queryByRole('button', { name: /^Review app/ })).toBeNull())
  expect(within(header()).getByRole('button', { name: 'Docs' })).toBeTruthy()

  fake.routes[BADGES] = { badges: [DOCS, { ...DOCS, id: 'more', label: 'More' }] } satisfies ProjectBadges
  fake.routes[stateOf('lonely', 'more')] = docs
  fake.emit('badges:changed', { projectId: 'p1' })
  await waitFor(() => expect(within(header()).getByRole('button', { name: 'More' })).toBeTruthy())
})

test('a badge’s action runs from its menu and checks again, and a failed one says why', async () => {
  const fake = mountShell({
    [BADGES]: { badges: [REVIEW] } satisfies ProjectBadges,
    [stateOf('feature', 'review')]: down,
    'POST /v1/worktrees/feature/badges/review/actions/restart': { ok: true, error: null },
  })
  await openWorktree('feature')
  await within(header()).findByRole('button', { name: 'Review app: down' })

  fireEvent.click(within(header()).getByRole('button', { name: 'Review app actions' }))
  expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Restart', 'Check now'])
  fake.routes[stateOf('feature', 'review')] = up
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Restart' }))
  await within(header()).findByRole('button', { name: 'Review app: up' })
  expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([{ method: 'POST', path: '/v1/worktrees/feature/badges/review/actions/restart', body: undefined }])

  fake.routes['POST /v1/worktrees/feature/badges/review/actions/restart'] = { ok: false, error: 'Review app: Restart exited with code 1. no such app' }
  fireEvent.click(within(header()).getByRole('button', { name: 'Review app actions' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Restart' }))
  expect(await screen.findByText('Review app: Restart exited with code 1. no such app')).toBeTruthy()
})

/** Opens Project settings at its Title bar page. */
async function openTitleBarSettings() {
  fireEvent.contextMenu(await find(() => document.querySelector<HTMLElement>('.project-tile')))
  fireEvent.click(await screen.findByText('Project settings…'))
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'Title bar' }))
  return screen.findByRole('region', { name: 'Title bar' })
}

test('the Title bar page of Project settings adds a badge, and saves the whole list', async () => {
  const sent: ProjectBadges[] = []
  const fake = mountShell({
    '/v1/projects/p1/icon-suggestion': { path: null },
    [BADGES]: { badges: [DOCS] } satisfies ProjectBadges,
    [`PUT ${BADGES}`]: (body: ProjectBadges) => (sent.push(body), { badges: body.badges.map((badge, i) => ({ ...badge, id: badge.id || `new-${i}` })) }),
  })
  const page = await openTitleBarSettings()
  await within(page).findByRole('group', { name: 'Docs' })

  fireEvent.click(within(page).getByRole('button', { name: 'Add badge' }))
  const card = within(page).getByRole('group', { name: 'New badge' })
  fireEvent.input(within(card).getByLabelText('Label'), { target: { value: 'Review app' } })
  fireEvent.click(within(card).getByText('with a PR'))
  expect(within(card).queryByText('the link answers')).toBeNull()
  fireEvent.click(within(card).getByText('command'))
  fireEvent.input(within(card).getByLabelText('Link command'), { target: { value: 'gh pr view {pr_number} --json comments' } })
  fireEvent.click(within(card).getByText('the link answers'))
  fireEvent.click(within(card).getByRole('button', { name: 'Add action' }))
  fireEvent.input(within(card).getByLabelText('Action label'), { target: { value: 'Restart' } })
  fireEvent.input(within(card).getByLabelText('Action command'), { target: { value: 'heroku ps:restart -a app-pr-{pr_number}' } })
  fireEvent.click(within(card).getByRole('button', { name: 'Move up' }))
  fireEvent.click(screen.getByText('save'))

  await waitFor(() => expect(sent).toEqual([{
    badges: [
      { id: '', label: 'Review app', shows: 'pr', linkKind: 'command', link: 'gh pr view {pr_number} --json comments', check: 'link', checkCommand: '', actions: [{ id: '', label: 'Restart', command: 'heroku ps:restart -a app-pr-{pr_number}' }] },
      DOCS,
    ],
  }]))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Project settings' })).toBeNull())
  expect(fake.calls.filter((call) => call.method === 'PUT')).toHaveLength(1)
})

test('a refused list keeps Project settings open at the Title bar page, and an untouched one isn’t sent', async () => {
  const fake = mountShell({
    '/v1/projects/p1/icon-suggestion': { path: null },
    [BADGES]: { badges: [DOCS] } satisfies ProjectBadges,
    [`PUT ${BADGES}`]: new ApiError(400, 'invalid_badge', 'Review app has no link to check.'),
  })
  const page = await openTitleBarSettings()
  await within(page).findByRole('group', { name: 'Docs' })
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'General' }))
  fireEvent.click(screen.getByText('save'))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Project settings' })).toBeNull())
  expect(fake.calls.filter((call) => call.method === 'PUT')).toEqual([])

  const again = await openTitleBarSettings()
  fireEvent.click(within(again).getByRole('button', { name: 'Remove badge' }))
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'General' }))
  fireEvent.click(screen.getByText('save'))
  expect(await within(again).findByRole('alert')).toHaveProperty('textContent', 'Review app has no link to check.')
  expect(screen.getByRole('region', { name: 'Title bar' })).toBe(again)
})
