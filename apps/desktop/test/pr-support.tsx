import { render, screen, waitFor } from '@solidjs/testing-library'
import { expect } from 'vitest'
import type { Project, PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import type { MergeSettings, PullDetail, PullFile } from '@gouda/plugin-github/contract.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { App } from '../src/App.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

export const PR_PATH = '/v1/github/repos/acme/widgets/pulls/7'
export const MERGE_SETTINGS_PATH = '/v1/github/repos/acme/widgets/merge-settings'

export const mergeSettings = (extra: Partial<MergeSettings> = {}): MergeSettings => ({
  methods: ['merge', 'squash', 'rebase'], defaultMethod: 'squash', autoMergeAllowed: true, deleteBranchOnMerge: false, defaultBranch: 'main', ...extra,
})

export function pullDetail(extra: { pull?: Partial<NonNullable<PullDetail['pull']>> } & Partial<Omit<PullDetail, 'pull'>> = {}): PullDetail {
  const { pull, ...rest } = extra
  return {
    pull: {
      number: 7, title: 'Add widgets', body: null, bodyHtml: null, lastEditedAt: null, state: 'open', draft: false, author: 'octocat', headSha: 'abc123', headRef: 'feature', baseRef: 'main',
      updatedAt: Date.now() - 3 * 3_600_000, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null, autoMergeEnabled: false, ...pull,
    },
    labels: [], reviews: [], requestedReviewers: [], requestedTeams: [], comments: [], commits: [], checks: [], threads: [],
    ...rest,
  }
}

export const coded = (code: string, status = 400, message = code) => new ApiError(status, code, message)

const project: Project = {
  id: 'p1', name: 'Widgets', slug: 'widgets', repoPath: '/code/widgets', colour: '#ff9357', label: null, iconPath: null, iconBackground: false,
  githubRepo: 'acme/widgets', baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
const worktree = (id: string, name: string, extra: Partial<Worktree> = {}): Worktree => ({
  id, projectId: 'p1', name, branch: name, path: `/code/${name}`, isPrimary: false, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0, ...extra,
})
const linked: PullRequest = { number: 7, title: 'Add widgets', url: 'https://github.com/acme/widgets/pull/7', state: 'open', headBranch: 'feature', updatedAt: 0, author: 'octocat', mine: true, review: null }

/** The shell on a project with two worktrees: `feature`, linked to acme/widgets#7, and `lonely`, with no PR. */
/** With `app`, the whole App mounts, shortcuts included. */
export function mountShell(routes: Record<string, unknown> = {}, options: { tool?: 'pr'; app?: boolean } = {}) {
  if (options.tool) localStorage.setItem('gouda.ui', JSON.stringify({ tool: options.tool, worktreeByProject: { p1: 'feature' } }))
  const fake = fakeApi({
    '/v1/projects': [project],
    '/v1/worktrees': [worktree('feature', 'feature', { prNumber: 7 }), worktree('lonely', 'lonely')],
    '/v1/git/status': {},
    '/v1/github/prs': { feature: linked },
    '/v1/sessions': [],
    '/v1/github/account': { connected: false },
    [PR_PATH]: pullDetail(),
    [MERGE_SETTINGS_PATH]: mergeSettings(),
    [`${PR_PATH}/files`]: { files: [], completeness: { kind: 'complete' } },
    [`${PR_PATH}/pending-comments`]: [],
    '/v1/worktrees/feature/guide': { pull: null, guide: null, stale: false, matchesPull: false },
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      {options.app ? <App /> : <AppProvider api={fake.api}><Shell /></AppProvider>}
    </StaticServiceProvider>
  ))
  return fake
}

/** Mounts the shell straight onto the Pull request tool and waits for the title. */
export async function openPr(routes: Record<string, unknown> = {}) {
  const fake = mountShell(routes, { tool: 'pr' })
  await waitFor(() => expect(document.querySelector('.pr-title')).not.toBeNull())
  return fake
}

export const section = (title: string) => screen.queryByRole('region', { name: title })

export const prFile = (path: string, extra: Partial<PullFile> = {}): PullFile => ({
  path, status: 'modified', additions: 1, deletions: 1, sha: 'b'.repeat(40), viewed: false, patch: '@@ -1 +1 @@\n-old\n+new', ...extra,
})

export const filesRoute = (files: PullFile[], completeness: unknown = { kind: 'complete' }) => ({ [`${PR_PATH}/files`]: { files, completeness } })
