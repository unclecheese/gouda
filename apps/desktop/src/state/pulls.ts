import { createMemo, createResource, type Accessor } from 'solid-js'
import type { GitStatus, Project, PullRequest, Worktree } from '@gouda/protocol/domain.ts'
import type { PullCandidate } from '@gouda/plugin-github/contract.ts'
import type { ApiClient } from '../api/client.ts'
import type { App } from './app.tsx'

type Asked = { worktreeId: string; git: string }

/**
 * Whether a worktree can open a pull request: its project is on GitHub, it has none linked, and its
 * branch has commits the project's default branch doesn't. Only the selected worktree is asked
 * about, again whenever its git status moves.
 */
export function createPullReadiness(api: ApiClient, selection: {
  worktree: Accessor<Worktree | null>
  project: Accessor<Project | null>
  data: { git: Record<string, GitStatus>; prs: Record<string, PullRequest> }
}): (worktreeId: string) => boolean {
  const asked = createMemo<Asked | null>(() => {
    const worktree = selection.worktree()
    const git = worktree ? selection.data.git[worktree.id] : undefined
    if (!worktree || !git?.branch || !selection.project()?.githubRepo || selection.data.prs[worktree.id]) return null
    return { worktreeId: worktree.id, git: JSON.stringify(git) }
  }, null, { equals: (a, b) => a?.worktreeId === b?.worktreeId && a?.git === b?.git })
  const [ahead] = createResource(asked, async ({ worktreeId }) => {
    const candidate = await api.get<PullCandidate>(`/v1/worktrees/${worktreeId}/pull-request/new`).catch(() => null)
    return { worktreeId, commits: candidate?.commits.length ?? 0 }
  })
  return (worktreeId) => asked()?.worktreeId === worktreeId && ahead.latest?.worktreeId === worktreeId && ahead.latest.commits > 0
}

/** Links a pull request the create dialog opened, without waiting for `github:prs`, and shows it in the Pull request tool. */
export function showCreatedPull(app: App, worktreeId: string, pr: PullRequest): void {
  app.setData('prs', worktreeId, pr)
  app.setUi({ createPullWorktreeId: null, tool: 'pr', section: null })
}
