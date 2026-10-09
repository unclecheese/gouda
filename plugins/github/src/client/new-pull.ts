import type { CandidateCommit } from '../contract.ts'

/** A branch name as a title: its last segment, dashes and underscores as spaces, the first letter upper case. */
export function humaniseBranch(branch: string): string {
  const words = (branch.split('/').pop() ?? branch).replace(/[-_]+/g, ' ').trim()
  return words ? words[0]!.toUpperCase() + words.slice(1) : branch
}

/** What a new pull request starts as: one commit's subject and body, or the branch as the title over a list of the commits' subjects. */
export function prefillPull(commits: CandidateCommit[], head: string): { title: string; body: string } {
  if (commits.length === 1) return { title: commits[0]!.subject, body: commits[0]!.body }
  return { title: humaniseBranch(head), body: commits.map((c) => `- ${c.subject}`).join('\n') }
}
