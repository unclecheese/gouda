/** Values substituted into worktree command templates, ported from agent-thing. */
export type CommandContext = {
  branch: string
  path: string
  repo_path: string
  color: string
  pr_number: string
  pr_url: string
  repo: string
  base: string
}

export const ENV_PREFIX = 'GOUDA_'
