/**
 * What the New-workspace dialog offers as "cut this branch from…".
 *
 * The list is deliberately wider than the local branches: a fresh clone often
 * has only the default branch checked out, so a base you want (`origin/spike`)
 * may exist solely as a remote ref. Git resolves either form, and `-b new
 * origin/spike` is as valid as `-b new spike`.
 */

export interface RemoteBranch {
  /** How git names it, and what we hand to the command: `origin/spike`. */
  display: string;
  /** The branch without its remote: `spike`. Only used to spot a local twin. */
  bare: string;
}

/** The base-branch choices for a new worktree, plus the one to preselect. */
export interface BaseBranches {
  branches: string[];
  defaultBranch: string;
}

export interface BaseBranchInput {
  local: string[];
  remote: RemoteBranch[];
  /** Resolved repo default (origin/HEAD, else main/master/develop). */
  defaultBranch: string;
}

/**
 * Ordered, deduped base choices: the default branch first (it's the answer
 * almost every time, and the dialog preselects it), then the remaining local
 * branches, then remote branches with no local counterpart — a remote whose
 * branch you already have locally would otherwise appear twice under two names
 * for the same commit.
 *
 * The default branch leads even when no ref matched it, so the dialog always
 * has something selected; git's own DWIM resolves it against `refs/remotes`.
 */
export function baseBranchChoices({ local, remote, defaultBranch }: BaseBranchInput): string[] {
  const locals = new Set(local);
  const sorted = (names: string[]): string[] => [...names].sort((a, b) => a.localeCompare(b));

  const out = [
    defaultBranch,
    ...sorted(local),
    ...sorted(remote.filter((r) => !locals.has(r.bare)).map((r) => r.display)),
  ];
  return [...new Set(out.filter(Boolean))];
}
