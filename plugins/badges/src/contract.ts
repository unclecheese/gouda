/** Where a badge comes from: the repo's `.gouda/badges.toml` as its default branch has it, or the personal `~/.gouda/badges.toml`. */
export type BadgeSource = 'repo' | 'user'

/** Which worktrees show a badge: every one, or those with a pull request. */
export type BadgeShows = 'all' | 'pr'

/** Where a badge links: nowhere, a URL with the worktree's values put in, or the first URL a command prints. */
export type BadgeLinkKind = 'none' | 'url' | 'command'

/** How a badge gets its status: it has none, its link answers below 400 or doesn't, or a command says. */
export type BadgeCheck = 'none' | 'link' | 'command'

/** A value a badge gives a workflow's input. Text can hold the worktree's values, as a command can. */
export type BadgeInput = string | number | boolean

/**
 * What an action asks for when it's run, to fill `{name}` in its command or its workflow's inputs. Text can be one of
 * `choices`, and is quoted for the shell in a command when it needs to be, or left out when empty. A boolean puts in its `flag` when ticked
 * and nothing when not, or true or false when it has none.
 */
export type BadgeParam =
  | { name: string; label: string; type: 'text'; default: string; choices: string[] | null; required: boolean }
  | { name: string; label: string; type: 'boolean'; default: boolean; flag: string | null }

/** What an action's params were given when it was run, by name. */
export type BadgeParamValues = Record<string, string | boolean>

/**
 * Something a badge offers in its menu: a command run in the worktree, or a workflow started there, by its id or file
 * name, with `inputs`. A workflow's input `for` a pull request takes the worktree's when `inputs` leaves it out.
 */
export type BadgeAction = { id: string; label: string; params: BadgeParam[] } & ({ command: string } | { workflow: string; inputs: Record<string, BadgeInput> })

/** The body of `POST /v1/worktrees/:id/badges/:badge/actions/:action`: what its params were given, each left out taking its default. */
export type RunBadgeAction = { params?: BadgeParamValues }

/**
 * Another of the project's badges that a badge shows by: it's left out of the title bar while that badge's status isn't
 * one of `tones`, unless one of its own actions is running.
 */
export type BadgeNeeds = { badge: string; tones: BadgeTone[] }

/**
 * A badge in the title bar of a project's worktrees, as a badge file has it. `link` is a URL with `linkKind` `url` and a
 * command with `command`. With `check` `command`, `checkCommand` is its status command: the last line it prints is the
 * status, green when it exits 0 and red when not, or a `{"text": …, "tone": …}` line says both. Commands and the URL
 * can hold the worktree's values as `{pr_number}`, `{branch}` and so on, and a status command or action the link as
 * `{url}`. Commands also get them as `GOUDA_PR_NUMBER`, `GOUDA_URL` and so on.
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
  needs: BadgeNeeds | null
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

/** The colour a badge's status shows in. */
export type BadgeTone = 'success' | 'error' | 'warn' | 'info'

export const BADGE_TONES: readonly BadgeTone[] = ['success', 'error', 'warn', 'info']

/** What a badge shows beside its label: up or down for its link, or what its status command printed. */
export type BadgeStatus = { text: string; tone: BadgeTone }

/**
 * `GET /v1/worktrees/:id/badges/:badge/state`: where the badge links in the worktree, and its status there, null for a
 * badge that has none. `detail` says more: what the link answered, why a command failed, or why there's no link.
 */
export type BadgeState = { url: string | null; status: BadgeStatus | null; detail: string | null }

/**
 * `POST /v1/worktrees/:id/badges/:badge/actions/:action`: whether the action's command exited 0, or its workflow
 * started, as the run `runId`, and if not, why.
 */
export type BadgeActionResult = { ok: boolean; error: string | null; runId?: string }

/** How a command action's run went, or that it's still going. */
export type BadgeActionLogStatus = 'running' | 'done' | 'failed'

/**
 * A command action's run in a worktree: the command as it ran, with the worktree's values and its params in, and its
 * output as it came, the last 200,000 characters of it. The service keeps a worktree's newest 20 while it runs.
 * `GET /v1/worktrees/:id/badges/logs` lists them, newest first, and `badges:action-log` says one started or ended.
 */
export type BadgeActionLog = {
  id: string
  worktreeId: string
  badge: string
  action: string
  command: string
  status: BadgeActionLogStatus
  output: string
  error: string | null
  startedAt: number
  endedAt: number | null
}

/** `badges:action-output`: a chunk of what a running action put out. */
export type BadgeActionOutput = { worktreeId: string; logId: string; text: string }

/** How often a badge is checked while its worktree is showing. */
export const BADGE_CHECK_EVERY_MS = 5 * 60_000
