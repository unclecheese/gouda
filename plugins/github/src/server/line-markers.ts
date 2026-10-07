import type { Worktree } from '@gouda/protocol/domain.ts'
import type { Git } from '@gouda/server/git.ts'
import type { LineRange } from '@gouda/plugin-editor/contract/markers.ts'
import { addedLineRanges, translateLineRanges } from '@gouda/plugin-editor/server/markers.ts'

/** A file's patch in the worktree's pull request, and the head commit that patch ends at. */
export type PullPatch = { headSha: string | null; patch: string | null }

const SHA = /^[0-9a-f]{40}$/i

/**
 * The lines of the file on disk that the pull request changes. The patch numbers lines as they are at
 * the pull's head, so a diff from that commit to the file on disk carries them past later local
 * commits and uncommitted edits. Without the head commit locally, nothing can be placed honestly.
 */
export async function pullRequestRanges(git: Git, worktree: Worktree, path: string, pull: PullPatch | null): Promise<LineRange[]> {
  if (!pull?.patch || !pull.headSha || !SHA.test(pull.headSha)) return []
  const cwd = worktree.path
  const head = await git.tryRun(cwd, ['rev-parse', '--verify', '--quiet', `${pull.headSha}^{commit}`])
  if (head?.toLowerCase() !== pull.headSha.toLowerCase()) return []
  const local = await git.run(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', head, '--', `:(literal)${path}`])
  return translateLineRanges(addedLineRanges(pull.patch), local)
}
