import { conflict, type HttpError } from '@gouda/server/http.ts'
import { GitFailure, type GitFailureCode } from './git-changes.ts'

const STDERR_LIMIT = 400

const MESSAGES: Record<Exclude<GitFailureCode, 'git_failed' | 'timeout'>, string> = {
  pull_not_fast_forward: "This branch and origin's copy of it have both moved on, so it can't fast-forward. Use Pull with rebase.",
  pull_conflict: 'Pulling would overwrite uncommitted changes. Commit or discard them, then pull again.',
  rebase_dirty: 'Commit or discard your changes first, then rebase.',
  rebase_conflict: 'Some files are still conflicted. Resolve them and mark them resolved, then continue.',
  no_operation: 'No rebase or merge is in progress.',
  no_remote: 'This repository has no remote. Add one named origin, then try again.',
  no_upstream: 'origin has no copy of this branch yet. Publish it first.',
  auth: "Git couldn't sign in to the remote. Check your git credentials, then try again.",
}

function message(failure: GitFailure): string {
  if (failure.code === 'git_failed') return failure.stderr.trim().slice(0, STDERR_LIMIT)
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
