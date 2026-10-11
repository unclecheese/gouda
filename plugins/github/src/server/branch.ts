import type { PullBranch } from '../contract.ts'
import { ownerAndName } from './client.ts'
import { failure } from './errors.ts'
import type { PullService } from './pulls.ts'
import type { PullKey } from './writes.ts'

const BRANCH_QUERY = `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) {
  deleteBranchOnMerge defaultBranchRef { name }
  pullRequest(number: $number) { merged headRefName headRef { id } isCrossRepository }
} }`

type BranchFacts = {
  merged: boolean
  headRefName: string
  headRef: { id: string } | null
  isCrossRepository: boolean
  deleteBranchOnMerge: boolean
  defaultBranch: string | null
}

/** What deciding on a pull's head branch takes, read fresh from GitHub. */
export async function branchFacts(pulls: PullService, { repo, number }: PullKey): Promise<BranchFacts> {
  type Answer = { repository: { deleteBranchOnMerge: boolean; defaultBranchRef: { name: string } | null; pullRequest: Omit<BranchFacts, 'deleteBranchOnMerge' | 'defaultBranch'> | null } | null }
  const data = await pulls.client.graphql<Answer>(await pulls.token(), BRANCH_QUERY, { ...ownerAndName(repo), number })
  const pull = data?.repository?.pullRequest
  if (!pull) throw failure(404, 'pull_not_found')
  return { ...pull, deleteBranchOnMerge: data.repository!.deleteBranchOnMerge, defaultBranch: data.repository!.defaultBranchRef?.name ?? null }
}

/** Why Gouda won't delete a pull's head branch, or null when it will. */
export function branchRefusal(facts: BranchFacts): 'pull_not_merged' | 'fork_branch' | 'default_branch' | null {
  if (!facts.merged) return 'pull_not_merged'
  if (facts.isCrossRepository) return 'fork_branch'
  if (facts.headRefName === facts.defaultBranch) return 'default_branch'
  return null
}

export async function pullBranch(pulls: PullService, pull: PullKey): Promise<PullBranch> {
  const facts = await branchFacts(pulls, pull)
  return { name: facts.headRefName, deletable: !branchRefusal(facts) && facts.headRef != null && !facts.deleteBranchOnMerge }
}
