/**
 * Turning a workspace NAME into a branch name.
 *
 * The create dialog asks for a workspace name in prose ("feat(planner): pill
 * hover states"), because that is what the user is actually naming — the row
 * they will read in the sidebar. But Gouda cuts a worktree 1:1 with a git
 * branch, and that branch is substituted verbatim into shell-run commands, so
 * it has to satisfy `isSafeBranchName` (see core/command/ref-safety.ts). The
 * name is kept as `Workspace.title` and this derives the branch beside it.
 *
 * The derived branch is shown under the field as it is typed rather than
 * silently applied: a user who cares which branch they get can see it, and one
 * who doesn't never has to think about it.
 */

/** Git's own limit is looser, but a path is built from this — keep it sane. */
const MAX_BRANCH_LENGTH = 100;

/**
 * Slugify a workspace name into a safe branch name, or '' when nothing usable
 * survives (a name of pure punctuation, or empty).
 *
 * `/`, `.`, `_`, `@` and `+` are all safe and all appear in real branch names,
 * but only `/` is worth preserving from prose — it is how people write
 * `feat/thing`, and a name typed as `feat(planner): pill hover states` should
 * not become `feat.planner.pill...`. Everything else unsafe collapses to a
 * single `-`.
 *
 * Git additionally refuses a ref with a leading/trailing `/`, or a `//`, so
 * those are trimmed here rather than left for `git worktree add` to reject with
 * a message about ref format. The other ref-format traps — a leading `.`, a
 * `..`, a trailing `.lock` — can't survive the charset pass, which keeps no
 * dots at all.
 */
export function branchFromName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    // Anything not safe-and-meaningful becomes a separator.
    .replace(/[^a-z0-9/]+/g, '-')
    // Collapse runs of separators, including ones straddling a slash.
    .replace(/-*\/-*/g, '/')
    .replace(/-{2,}/g, '-')
    .replace(/\/{2,}/g, '/')
    // Git refuses a component that is empty or starts with a dot; both are
    // already impossible above, so only the edges are left to tidy.
    .replace(/^[-/]+/, '')
    .replace(/[-/]+$/, '')
    .slice(0, MAX_BRANCH_LENGTH)
    // A slice can reintroduce a trailing separator.
    .replace(/[-/]+$/, '');
  return slug;
}

/**
 * The name for a worktree branched off one named `base`: `base-2`, or the next number that neither names a worktree
 * nor derives a branch in `taken`, which holds the project's worktree names and branches. A base numbered off another
 * in `taken`, as `feat-2` is off `feat`, counts on from that one, so branching it gives `feat-3`.
 */
export function branchedName(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const numbered = /^(.+)-(\d+)$/.exec(base);
  const root = numbered && used.has(numbered[1]!) ? numbered[1]! : base;
  for (let n = 2; ; n++) {
    const name = `${root}-${n}`;
    if (!used.has(name) && !used.has(branchFromName(name))) return name;
  }
}
