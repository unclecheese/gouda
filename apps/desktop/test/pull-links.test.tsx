import { cleanup, render, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { OpenedPull } from '@gouda/plugin-github/contract.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider, useApp, type App } from '../src/state/app.tsx'
import { openLink, pullLinkOf } from '../src/state/links.ts'
import { fakeApi } from './fake-api.ts'

beforeEach(() => globalThis.localStorage?.clear?.())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const project = (id: string): Project => ({
  id, name: id, slug: id, repoPath: `/code/${id}`, colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: 'acme/widgets', baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
})
const review: Worktree = {
  id: 'w2', projectId: 'p2', name: 'theirs', branch: 'theirs', path: '/code/theirs', isPrimary: false, archivedAt: null, prNumber: 8, provisioning: null, order: 0, createdAt: 0,
}

async function mount(open: (body: Record<string, unknown>) => OpenedPull) {
  const fake = fakeApi({
    '/v1/projects': [project('p1'), project('p2')], '/v1/worktrees': [review], '/v1/git/status': {}, '/v1/github/prs': {}, '/v1/sessions': [],
    'POST /v1/github/pulls/open': open,
  })
  let app!: App
  const Probe = () => {
    app = useApp()
    return null
  }
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Probe /></AppProvider>
    </StaticServiceProvider>
  ))
  await waitFor(() => expect(app.data.projects).toHaveLength(2))
  app.setUi('projectId', 'p1')
  const opens = () => fake.calls.filter((call) => call.path === '/v1/github/pulls/open').map((call) => call.body)
  return { app, opens }
}

test('a pull link names a repo and a number', () => {
  expect(pullLinkOf('gouda://pull/acme/widgets/7')).toEqual({ repo: 'acme/widgets', number: 7 })
  expect(pullLinkOf('gouda://pull/acme/my.repo-2/12/?from=github')).toEqual({ repo: 'acme/my.repo-2', number: 12 })
  expect(pullLinkOf('gouda://pull/acme/widgets')).toBeNull()
  expect(pullLinkOf('gouda://pull/acme/widgets/seven')).toBeNull()
  expect(pullLinkOf('https://github.com/acme/widgets/pull/7')).toBeNull()
})

test('a pull link shows the worktree it opens, in Reviews for someone else’s', async () => {
  const { app, opens } = await mount(() => ({ worktree: review, created: false, review: true }))
  openLink(app, 'gouda://pull/acme/widgets/8')
  await waitFor(() => expect(app.ui.projectId).toBe('p2'))
  expect(opens()).toEqual([{ repo: 'acme/widgets', number: 8, projectId: 'p1' }])
  expect(app.ui.worktreeByProject.p2).toBe('w2')
  expect(app.ui.modeByProject.p2).toBe('reviews')
})

test('a fork’s pull request is checked out only once it’s confirmed', async () => {
  const fromFork = (body: Record<string, unknown>) => {
    if (!body.fork) throw new ApiError(409, 'pull_from_fork', '#8 comes from a fork.', { title: 'From a fork' })
    return { worktree: review, created: true, review: true }
  }
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  const declined = await mount(fromFork)
  openLink(declined.app, 'gouda://pull/acme/widgets/8')
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
  expect(confirm.mock.calls[0]![0]).toContain('Check out “From a fork” anyway?')
  await Promise.resolve()
  expect(declined.opens()).toHaveLength(1)
  expect(declined.app.ui.projectId).toBe('p1')
  cleanup()

  confirm.mockReturnValue(true)
  const confirmed = await mount(fromFork)
  openLink(confirmed.app, 'gouda://pull/acme/widgets/8')
  await waitFor(() => expect(confirmed.app.ui.worktreeByProject.p2).toBe('w2'))
  expect(confirmed.opens()).toEqual([{ repo: 'acme/widgets', number: 8, projectId: 'p1' }, { repo: 'acme/widgets', number: 8, projectId: 'p1', fork: true }])
})

test('a link Gouda can’t open, or a pull request it can’t, says why', async () => {
  const { app } = await mount(() => {
    throw new ApiError(404, 'no_project', 'No project in Gouda is acme/gadgets.')
  })
  openLink(app, 'gouda://settings')
  openLink(app, 'gouda://pull/acme/gadgets/1')
  await waitFor(() => expect(app.toasts().map((toast) => toast.message)).toEqual(['Gouda can’t open gouda://settings.', 'No project in Gouda is acme/gadgets.']))
})
