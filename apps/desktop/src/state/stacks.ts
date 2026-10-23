import type { PrStack, StackMember } from '@gouda/plugin-github/contract.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { App } from './app.tsx'

/** A stack's members still to merge, bottom first. */
export const openMembers = (stack: PrStack): StackMember[] => stack.members.filter((member) => !member.merged)

/** The stack the worktree's branch is an open member of, if any. */
export function stackOf(app: App, worktree: Worktree): PrStack | null {
  return app.stacks(worktree.projectId).find((stack) => openMembers(stack).some((member) => member.branch === worktree.branch)) ?? null
}

/** The pull request the PR tool shows for a worktree: the member of its stack picked there, or its own. */
export function shownPull(app: App, worktree: Worktree): number | null {
  const picked = app.ui.stackPullByWorktree[worktree.id]
  const stack = picked == null ? null : stackOf(app, worktree)
  if (stack && openMembers(stack).some((member) => member.pr === picked)) return picked!
  return app.data.prs[worktree.id]?.number ?? null
}

/** Whether the PR tool has something to show for the worktree: its own pull request, or its stack's. */
export function hasPull(app: App, worktree: Worktree): boolean {
  return shownPull(app, worktree) != null || (stackOf(app, worktree)?.members.some((member) => member.pr != null && !member.merged) ?? false)
}

/** What a session handed a task on a stack is first told: the task, then how to put each part on the branch it belongs on. */
export const delegation = (task: string) => [
  task.trim(),
  "This worktree is on a gh stack. Read stack_overview first and work out which branch each part of this belongs on. Make the changes here, then commit each part to its branch with stack_commit, naming its files. Commit what belongs on this worktree's own branch with git as usual. Don't push until I ask.",
].join('\n\n')

/** A stack as the sidebar shows it: the worktree highest up it stands for it, and the others holding its members tuck under. */
export type FoldedStack = { stack: PrStack; home: Worktree; tucked: Worktree[] }

/** How worktrees fold into stacks, by the home worktree's id, and which worktrees tuck under one. Worktrees on no stack are left alone. */
export function foldStacks(stacks: readonly PrStack[], worktrees: readonly Worktree[]): { folded: Map<string, FoldedStack>; tucked: Set<string> } {
  const folded = new Map<string, FoldedStack>()
  const tucked = new Set<string>()
  for (const stack of stacks) {
    const branches = openMembers(stack).map((member) => member.branch)
    const held = worktrees
      .filter((worktree) => branches.includes(worktree.branch) && !tucked.has(worktree.id) && !folded.has(worktree.id))
      .sort((a, b) => branches.indexOf(b.branch) - branches.indexOf(a.branch))
    const [home, ...rest] = held
    if (!home) continue
    folded.set(home.id, { stack, home, tucked: rest })
    for (const worktree of rest) tucked.add(worktree.id)
  }
  return { folded, tucked }
}

/**
 * Opens a stack member: the worktree that has its branch, showing its own pull request, or else the stack's home
 * worktree with the PR tool on the member's.
 */
export function openMember(app: App, folded: FoldedStack, member: StackMember, holder: Worktree | undefined): void {
  const target = holder ?? folded.home
  app.setUi('worktreeByProject', target.projectId, target.id)
  app.setUi('section', null)
  if (holder) {
    app.setUi('stackPullByWorktree', holder.id, undefined)
    return
  }
  if (member.pr == null) return
  app.setUi('stackPullByWorktree', folded.home.id, member.pr)
  app.setUi('tool', 'pr')
}
