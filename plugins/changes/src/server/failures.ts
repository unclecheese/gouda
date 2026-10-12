import { operationInProgress } from '@gouda/protocol/domain.ts'
import { conflict, type HttpError } from '@gouda/server/http.ts'
import { REMOTE_MESSAGES } from '@gouda/server/push.ts'
import { GitFailure, type GitFailureCode } from './git-changes.ts'

const STDERR_LIMIT = 400

const MESSAGES: Record<Exclude<GitFailureCode, 'git_failed' | 'timeout' | 'rebase_dirty' | 'operation_in_progress' | 'conflict_markers' | 'pull_not_fast_forward' | 'no_upstream' | 'branch_exists'>, string> = {
  pull_conflict: 'Pulling would overwrite uncommitted changes. Commit or discard them, then pull again.',
  rebase_conflict: 'Some files are still conflicted. Resolve them and mark them resolved, then continue.',
  rebase_empty: 'Resolving the conflict left this commit with no changes. Skip it to carry on with the rest.',
  no_operation: 'No rebase, merge, cherry-pick or revert is in progress.',
  worktree_busy: 'Another git process is using this repo. Try again in a moment.',
  diff_stale: 'This file changed since its diff was shown.',
  stash_dirty: 'Commit, stash or discard your changes first, so the stash isn’t applied over them.',
  stash_gone: 'That stash is gone. Another worktree may have popped or dropped it.',
  switch_dirty: 'Switching would overwrite uncommitted changes. Stash them and switch, or commit or discard them first.',
  branch_in_use: 'That branch is checked out in another worktree.',
  conflicts_unresolved: 'Resolve the conflicted files first.',
  not_conflicted: 'That file isn’t conflicted.',
  no_stage: 'Only one side has this file, so there’s nothing to merge. Keep a side instead.',
  ...REMOTE_MESSAGES,
}

function message(failure: GitFailure): string {
  if (failure.code === 'git_failed') return failure.stderr.trim().slice(0, STDERR_LIMIT)
  if (failure.code === 'rebase_dirty') return `Commit or discard your changes first, then ${failure.detail.next ?? 'rebase'}.`
  if (failure.code === 'conflict_markers') {
    const count = failure.detail.markers ?? 0
    return `${failure.detail.path} still has ${count} conflict marker${count === 1 ? '' : 's'}.`
  }
  if (failure.code === 'branch_exists') {
    const { branch, tracks } = failure.detail
    if (tracks) return `Your ${branch} branch already tracks ${tracks}.`
    return branch ? `You already have a ${branch} branch.` : 'A branch with that name already exists.'
  }
  if (failure.code === 'operation_in_progress') return operationInProgress(failure.detail.operation ?? 'rebase')
  const remote = failure.detail.remote ?? 'origin'
  if (failure.code === 'pull_not_fast_forward') return `This branch and ${remote}'s copy of it have both moved on, so it can't fast-forward. Use Pull with rebase.`
  if (failure.code === 'no_upstream') return `${remote} has no copy of this branch yet. Publish it first.`
  if (failure.code === 'timeout') {
    return failure.network ? "The remote didn't answer in time. Check your connection and git credentials, then try again." : "Git didn't finish in time, so it was stopped."
  }
  return MESSAGES[failure.code]
}

/** A git failure as the 409 the caller reads, named by its code. */
export function failureResponse(failure: GitFailure): HttpError {
  return conflict(failure.code, message(failure))
}

/** Waits for `work`, turning a git failure into the 409 that names it. */
export async function failing<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch (error) {
    throw error instanceof GitFailure ? failureResponse(error) : error
  }
}
