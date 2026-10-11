import type { ServiceContext } from '@gouda/server/service.ts'
import type { GitHubClient } from './client.ts'

/**
 * The remote holding the repo origin's GitHub repo was forked from, while the project's pull requests still go to
 * origin. Null without a token, when origin isn't a fork, or when no other remote has its parent.
 */
export async function parentRemote(ctx: ServiceContext, client: GitHubClient, token: string | null, projectId: string): Promise<string | null> {
  const project = ctx.projects.get(projectId)
  if (!token || project.baseRemote !== 'origin') return null
  const remotes = await ctx.git.remotes(project.repoPath)
  const fork = remotes.find((r) => r.name === 'origin')?.githubRepo
  const parent = fork ? (await client.parentRepo(token, fork))?.toLowerCase() : null
  return (parent && remotes.find((r) => r.name !== 'origin' && r.githubRepo?.toLowerCase() === parent)?.name) || null
}
