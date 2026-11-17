/** Where a badge comes from: the repo's `.gouda/badges.toml` as its default branch has it, or the personal `~/.gouda/badges.toml`. */
export type BadgeSource = 'repo' | 'user'

/** Which worktrees show a badge: every one, or those with a pull request. */
export type BadgeShows = 'all' | 'pr'

/** Where a badge links: nowhere, a URL with the worktree's values put in, or the first URL a command prints. */
export type BadgeLinkKind = 'none' | 'url' | 'command'

/** How a badge tells whether it's up: it doesn't, its link answers below 400, or a command exits 0. */
export type BadgeCheck = 'none' | 'link' | 'command'

/** A command a badge offers in its menu, run in the worktree. */
export type BadgeAction = { id: string; label: string; command: string }

/**
 * A badge in the title bar of a project's worktrees, as a badge file has it. `link` is a URL with `linkKind` `url` and a command with
 * `command`. Commands and the URL can hold the worktree's values as `{pr_number}`, `{branch}` and so on, and a check
 * or action the link as `{url}`. Commands also get them as `GOUDA_PR_NUMBER`, `GOUDA_URL` and so on.
 */
export type Badge = {
  id: string
  label: string
  source: BadgeSource
  shows: BadgeShows
  linkKind: BadgeLinkKind
  link: string
  check: BadgeCheck
  checkCommand: string
  actions: BadgeAction[]
}

/** A badge, or a whole badge file, that Gouda couldn't use, and why. */
export type BadgeProblem = { source: BadgeSource; message: string }

/** Where each badge file is: the repo's, read from `ref`, and the personal one. */
export type BadgeFiles = { repo: { path: string; ref: string }; user: { path: string } }

/** `GET /v1/projects/:id/badges`: the project's badges in title bar order, the repo's first, what couldn't be used, and where the files are. */
export type ProjectBadges = { badges: Badge[]; problems: BadgeProblem[]; files: BadgeFiles }

/** `POST /v1/projects/:id/badges/personal`: the personal badge file, written with a commented example when there wasn't one. */
export type PersonalBadgeFile = { path: string }

/**
 * `GET /v1/worktrees/:id/badges/:badge/state`: where the badge links in the worktree, and whether it's up. `up` is
 * null for a badge that isn't checked. `detail` says what the check found, or why there's no link.
 */
export type BadgeState = { url: string | null; up: boolean | null; detail: string | null }

/** `POST /v1/worktrees/:id/badges/:badge/actions/:action`: whether the action's command exited 0, and if not, why. */
export type BadgeActionResult = { ok: boolean; error: string | null }

/** How often a badge is checked while its worktree is showing. */
export const BADGE_CHECK_EVERY_MS = 5 * 60_000
