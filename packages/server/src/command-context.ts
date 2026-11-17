import type { CommandContext } from '@gouda/core/command/context.ts'
import { commandEnv } from '@gouda/core/command/template.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'

/** What a command run for the worktree can hold as `{branch}`, `{pr_number}` and so on, and gets as `GOUDA_BRANCH` and so on. */
export function worktreeCommandContext(project: Project, worktree: Worktree): CommandContext {
  const pr = worktree.prNumber
  return {
    branch: worktree.branch,
    path: worktree.path,
    repo_path: project.repoPath,
    color: project.colour,
    pr_number: pr ? String(pr) : '',
    pr_url: pr && project.githubRepo ? `https://github.com/${project.githubRepo}/pull/${pr}` : '',
    repo: project.githubRepo ?? '',
    base: project.defaultBranch,
  }
}

/** The worktree's values as a command's environment: `GOUDA_PATH`, `GOUDA_BRANCH`, `GOUDA_PR_NUMBER` and so on. */
export const worktreeCommandEnv = (project: Project, worktree: Worktree): Record<string, string> => commandEnv(worktreeCommandContext(project, worktree))
