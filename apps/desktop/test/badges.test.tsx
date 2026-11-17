import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Badge, BadgeState, BadgeStatus, ProjectBadges } from '@gouda/plugin-badges/contract.ts'
import { mountShell } from './pr-support.tsx'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const REVIEW: Badge = {
  id: 'review', label: 'Review app', source: 'user', shows: 'pr', linkKind: 'url', link: 'https://app-pr-{pr_number}.test', check: 'link', checkCommand: '', needs: null,
  actions: [{ id: 'restart', label: 'Restart', params: [], command: 'heroku ps:restart' }],
}
const DOCS: Badge = { id: 'docs', label: 'Docs', source: 'repo', shows: 'all', linkKind: 'url', link: 'https://docs.test', check: 'none', checkCommand: '', needs: null, actions: [] }
const BADGES = '/v1/projects/p1/badges'
const listed = (badges: Badge[], problems: ProjectBadges['problems'] = []): ProjectBadges => ({
  badges,
  problems,
  files: { repo: { path: '.gouda/badges.toml', ref: 'origin/main' }, user: { path: '/Users/me/.gouda/badges.toml' } },
})
const stateOf = (worktree: string, badge: string) => `/v1/worktrees/${worktree}/badges/${badge}/state`
const up: BadgeState = { url: 'https://app-pr-7.test', status: { text: 'up', tone: 'success' }, detail: 'It answered 200.' }
const down: BadgeState = { url: 'https://app-pr-7.test', status: { text: 'down', tone: 'error' }, detail: 'It answered 404.' }
const docs: BadgeState = { url: 'https://docs.test', status: null, detail: null }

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
    [BADGES]: listed([REVIEW, DOCS]),
    [stateOf('feature', 'review')]: up,
    [stateOf('feature', 'docs')]: docs,
    [stateOf('lonely', 'docs')]: docs,
  })

  await openWorktree('feature')
  await waitFor(() => expect(pills()).toEqual(expect.arrayContaining(['Review app', 'Review app: up', 'Docs'])))
  expect(pills()).not.toContain('Review app actions')
  fireEvent.click(within(header()).getByRole('button', { name: 'Review app' }))
  expect(opened).toHaveBeenCalledWith('https://app-pr-7.test', '_blank', 'noopener')

  await openWorktree('lonely')
  await waitFor(() => expect(within(header()).queryByRole('button', { name: /^Review app/ })).toBeNull())
  expect(within(header()).getByRole('button', { name: 'Docs' })).toBeTruthy()

  fake.routes[BADGES] = listed([DOCS, { ...DOCS, id: 'more', label: 'More' }])
  fake.routes[stateOf('lonely', 'more')] = docs
  const checks = () => fake.calls.filter((call) => call.path === stateOf('lonely', 'docs')).length
  const before = checks()
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(within(header()).getByRole('button', { name: 'More' })).toBeTruthy())
  window.dispatchEvent(new Event('focus'))
  await waitFor(() => expect(fake.calls.filter((call) => call.path === BADGES).length).toBeGreaterThanOrEqual(3))
  expect(checks()).toBe(before)
})

test('a badge’s status opens its actions, one runs and checks again, and a failed one says why', async () => {
  const fake = mountShell({
    [BADGES]: listed([REVIEW]),
    [stateOf('feature', 'review')]: down,
    'POST /v1/worktrees/feature/badges/review/actions/restart': { ok: true, error: null },
  })
  await openWorktree('feature')
  await within(header()).findByRole('button', { name: 'Review app: down' })

  expect(within(header()).getByRole('button', { name: 'Review app: down' }).querySelector('.g-badge')!.getAttribute('data-tone')).toBe('danger')
  fireEvent.click(within(header()).getByRole('button', { name: 'Review app: down' }))
  expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Restart', 'Check now'])
  fake.routes[stateOf('feature', 'review')] = up
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Restart' }))
  await within(header()).findByRole('button', { name: 'Review app: up' })
  expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([{ method: 'POST', path: '/v1/worktrees/feature/badges/review/actions/restart', body: undefined }])

  fake.routes['POST /v1/worktrees/feature/badges/review/actions/restart'] = { ok: false, error: 'Review app: Restart exited with code 1. no such app' }
  fireEvent.click(within(header()).getByRole('button', { name: 'Review app: up' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Restart' }))
  expect(await screen.findByText('Review app: Restart exited with code 1. no such app')).toBeTruthy()
})

test('a status command’s text shows in its tone, and a badge with no status keeps its actions behind a menu button', async () => {
  const tier: Badge = { ...DOCS, id: 'tier', label: 'Review DB', linkKind: 'none', link: '', check: 'command', checkCommand: 'runn review-app db-tier' }
  const links: Badge = { ...DOCS, id: 'links', label: 'Links', actions: [{ id: 'copy', label: 'Copy', params: [], command: 'pbcopy' }] }
  mountShell({
    [BADGES]: listed([tier, links]),
    [stateOf('feature', 'tier')]: { url: null, status: { text: 'standard-6 (4h 36m left)', tone: 'info' }, detail: null } satisfies BadgeState,
    [stateOf('feature', 'links')]: docs,
  })
  await openWorktree('feature')
  const status = await within(header()).findByRole('button', { name: 'Review DB: standard-6 (4h 36m left)' })
  expect(status.querySelector('.g-badge')!.getAttribute('data-tone')).toBe('neutral')
  fireEvent.click(status)
  expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Check now'])
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

  fireEvent.click(within(header()).getByRole('button', { name: 'Links actions' }))
  await waitFor(() => expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Copy']))
})

test('a workflow action shows as running until its run ends, then checks again, and a run that failed says so', async () => {
  const db: Badge = { ...DOCS, id: 'db', label: 'Review DB', linkKind: 'none', link: '', check: 'command', checkCommand: 'db-tier', actions: [{ id: 'seed', label: 'Seed', params: [], workflow: 'seed', inputs: {} }] }
  const said = (text: string, tone: BadgeStatus['tone']): BadgeState => ({ url: null, status: { text, tone }, detail: null })
  const ran = (runId: string, status: string) => ({ worktreeId: 'feature', runId, rootRunId: runId, status })
  const fake = mountShell({
    [BADGES]: listed([db]),
    [stateOf('feature', 'db')]: said('empty', 'warn'),
    'POST /v1/worktrees/feature/badges/db/actions/seed': { ok: true, error: null, runId: 'r1' },
  })
  await openWorktree('feature')
  fireEvent.click(await within(header()).findByRole('button', { name: 'Review DB: empty' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Seed' }))
  await within(header()).findByRole('button', { name: 'Review DB: Seed…' })
  fake.routes[stateOf('feature', 'db')] = said('seeded', 'success')
  fake.emit('workflows:run-changed', ran('r1', 'running'))
  fake.emit('workflows:run-changed', ran('child', 'done'))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(within(header()).getByRole('button', { name: 'Review DB: Seed…' })).toBeTruthy()
  fake.emit('workflows:run-changed', ran('r1', 'done'))
  await within(header()).findByRole('button', { name: 'Review DB: seeded' })

  fake.routes['POST /v1/worktrees/feature/badges/db/actions/seed'] = { ok: true, error: null, runId: 'r2' }
  fireEvent.click(within(header()).getByRole('button', { name: 'Review DB: seeded' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Seed' }))
  fake.emit('workflows:run-changed', ran('r2', 'failed'))
  expect(await screen.findByText('Review DB: Seed failed. Its run is in Workflows.')).toBeTruthy()
})

test('a badge that needs another shows while that one’s status is a tone it shows by, and stays while its action runs', async () => {
  const db: Badge = {
    ...DOCS, id: 'db', label: 'Review DB', linkKind: 'none', link: '', check: 'command', checkCommand: 'db-tier',
    needs: { badge: 'review', tones: ['success', 'error'] }, actions: [{ id: 'seed', label: 'Seed', params: [], workflow: 'seed', inputs: {} }],
  }
  const absent: BadgeState = { url: null, status: { text: 'not deployed', tone: 'warn' }, detail: null }
  const fake = mountShell({
    [BADGES]: listed([REVIEW, db]),
    [stateOf('feature', 'review')]: absent,
    [stateOf('feature', 'db')]: { url: null, status: { text: 'crunchy', tone: 'success' }, detail: null } satisfies BadgeState,
    'POST /v1/worktrees/feature/badges/db/actions/seed': { ok: true, error: null, runId: 'r1' },
  })
  const recheckReview = async (from: string, to: string) => {
    fireEvent.click(within(header()).getByRole('button', { name: `Review app: ${from}` }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Check now' }))
    await within(header()).findByRole('button', { name: `Review app: ${to}` })
  }
  await openWorktree('feature')
  await within(header()).findByRole('button', { name: 'Review app: not deployed' })
  expect(pills()).not.toContain('Review DB')
  expect(fake.calls.some((call) => call.path === stateOf('feature', 'db'))).toBe(false)

  fake.routes[stateOf('feature', 'review')] = down
  await recheckReview('not deployed', 'down')
  fireEvent.click(await within(header()).findByRole('button', { name: 'Review DB: crunchy' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Seed' }))
  await within(header()).findByRole('button', { name: 'Review DB: Seed…' })

  fake.routes[stateOf('feature', 'review')] = absent
  await recheckReview('down', 'not deployed')
  expect(within(header()).getByRole('button', { name: 'Review DB: Seed…' })).toBeTruthy()
  fake.emit('workflows:run-changed', { worktreeId: 'feature', runId: 'r1', rootRunId: 'r1', status: 'done' })
  await waitFor(() => expect(pills()).not.toContain('Review DB'))
})

test('an action with params asks for them first, and runs with what was chosen', async () => {
  const db: Badge = {
    ...DOCS, id: 'db', label: 'Review DB', linkKind: 'none', link: '', check: 'command', checkCommand: 'db-tier',
    actions: [{
      id: 'scale', label: 'Scale up', command: 'db-tier {tier} --ttl={ttl} {auto_revert}', params: [
        { name: 'tier', label: 'Tier', type: 'text', default: 'standard-0', choices: ['standard-0', 'standard-6'], required: false },
        { name: 'ttl', label: 'Keep it for', type: 'text', default: '4h', choices: null, required: true },
        { name: 'auto_revert', label: 'Revert automatically', type: 'boolean', default: false, flag: '--auto-revert' },
      ],
    }],
  }
  const fake = mountShell({
    [BADGES]: listed([db]),
    [stateOf('feature', 'db')]: { url: null, status: { text: 'standard-0', tone: 'info' }, detail: null },
    'POST /v1/worktrees/feature/badges/db/actions/scale': { ok: true, error: null },
  })
  await openWorktree('feature')
  fireEvent.click(await within(header()).findByRole('button', { name: 'Review DB: standard-0' }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Scale up…' }))
  const dialog = await screen.findByRole('dialog', { name: 'Review DB: Scale up' })
  expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([])

  fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'standard-6' } })
  const ttl = within(dialog).getByRole('textbox')
  fireEvent.input(ttl, { target: { value: '' } })
  expect(within(dialog).getByRole('button', { name: 'Run' })).toHaveProperty('disabled', true)
  fireEvent.input(ttl, { target: { value: '2h' } })
  fireEvent.click(within(dialog).getByLabelText('Revert automatically'))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Run' }))

  await waitFor(() => expect(fake.calls.filter((call) => call.method === 'POST')).toEqual([
    { method: 'POST', path: '/v1/worktrees/feature/badges/db/actions/scale', body: { params: { tier: 'standard-6', ttl: '2h', auto_revert: true } } },
  ]))
  expect(screen.queryByRole('dialog', { name: 'Review DB: Scale up' })).toBeNull()
})

/** Opens Project settings at its Title bar page. */
async function openTitleBarSettings() {
  fireEvent.contextMenu(await find(() => document.querySelector<HTMLElement>('.project-tile')))
  fireEvent.click(await screen.findByText('Project settings…'))
  fireEvent.click(within(await screen.findByRole('navigation', { name: 'Project settings pages' })).getByRole('button', { name: 'Title bar' }))
  return screen.findByRole('region', { name: 'Title bar' })
}

test('a badge file Gouda couldn’t use all of shows as a warning that opens the Title bar settings, which say why', async () => {
  mountShell({
    '/v1/projects/p1/icon-suggestion': { path: null },
    [BADGES]: listed([DOCS], [{ source: 'user', message: 'Typo has no setting called link_comand.' }]),
    [stateOf('feature', 'docs')]: docs,
  })
  await openWorktree('feature')
  fireEvent.click(await within(header()).findByRole('button', { name: 'Badge file problems' }))
  const page = await screen.findByRole('region', { name: 'Title bar' })
  expect((await within(page).findByRole('alert')).textContent).toBe('Your badge file: Typo has no setting called link_comand.')
})

test('the Title bar page lists each badge with where it comes from and what it does, and shows your badge file', async () => {
  const fake = mountShell({
    '/v1/projects/p1/icon-suggestion': { path: null },
    [BADGES]: listed([DOCS, { ...REVIEW, linkKind: 'command', link: 'gh pr view {pr_number}' }]),
    [`POST ${BADGES}/personal`]: { path: '/Users/me/.gouda/badges.toml' },
  })
  const page = await openTitleBarSettings()
  const review = await within(page).findByRole('group', { name: 'Review app' })
  expect(within(review).getByText('yours')).toBeTruthy()
  expect(review.querySelector('.badge-summary')!.textContent).toBe(
    'Shows onworktrees with a pull requestLinks tothe first URL gh pr view {pr_number} printsStatusup while the link answers below 400Restartheroku ps:restart',
  )
  expect(within(within(page).getByRole('group', { name: 'Docs' })).getByText('repo')).toBeTruthy()
  expect(page.textContent).toContain('read from origin/main')

  fireEvent.click(within(page).getByRole('button', { name: 'Show your badge file' }))
  await waitFor(() => expect(fake.calls).toContainEqual({ method: 'POST', path: `${BADGES}/personal`, body: undefined }))
  expect(fake.calls.filter((call) => call.method === 'PUT')).toEqual([])
})
