import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { isTable } from '@gouda/core/values.ts'
import type { Project } from '@gouda/protocol/domain.ts'
import type { Git } from '@gouda/server/git.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { BADGE_TONES, type Badge, type BadgeAction, type BadgeInput, type BadgeNeeds, type BadgeParam, type BadgeProblem, type BadgeShows, type BadgeSource, type BadgeTone, type ProjectBadges } from '../contract.ts'

/** The repo's badge file, read from its default branch so a pull request checked out can't run its own commands. */
export const REPO_BADGES = '.gouda/badges.toml'

export const personalBadges = (home: string): string => join(home, '.gouda', 'badges.toml')

const MAX_BADGES = 12
const MAX_ACTIONS = 8
const LABEL_CAP = 40
const TEXT_CAP = 4000
const ID = /^[a-z0-9-]{1,40}$/
const SHOWS: readonly BadgeShows[] = ['all', 'pr']
const BADGE_KEYS = new Set(['id', 'label', 'projects', 'shows', 'link', 'link_command', 'check', 'status', 'needs', 'actions'])
const NEEDS_KEYS = new Set(['badge', 'tones'])
const ACTION_KEYS = new Set(['id', 'label', 'command', 'workflow', 'inputs', 'params'])
const PARAM_KEYS = new Set(['name', 'label', 'type', 'default', 'choices', 'required', 'flag'])
const MAX_PARAMS = 8
const PARAM_NAME = /^[a-z][a-z0-9_]{0,39}$/
/** The values every command already has, which a param can't be named for. */
const TAKEN_NAMES = new Set(['branch', 'path', 'repo_path', 'color', 'pr_number', 'pr_url', 'repo', 'base', 'url'])

class Refused extends Error {}

const slug = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')

function text(table: Record<string, unknown>, key: string, what: string): string {
  const value = table[key]
  if (value == null) return ''
  if (typeof value !== 'string') throw new Refused(`${what} is text.`)
  const cap = key === 'label' ? LABEL_CAP : TEXT_CAP
  if (value.length > cap) throw new Refused(`${what} is longer than ${cap} characters.`)
  return value.trim()
}

function idOf(table: Record<string, unknown>, label: string, what: string): string {
  if (table.id == null) {
    const made = slug(label)
    if (!made) throw new Refused(`Give ${what} an id, as its label has no letters or digits to make one from.`)
    return made
  }
  if (typeof table.id !== 'string' || !ID.test(table.id)) throw new Refused(`${what}’s id is lowercase letters, digits and dashes.`)
  return table.id
}

function known(table: Record<string, unknown>, keys: Set<string>, what: string) {
  const extra = Object.keys(table).find((key) => !keys.has(key))
  if (extra) throw new Refused(`${what} has no setting called ${extra}.`)
}

const spoken = (name: string) => name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, ' ')

function param(input: unknown, what: string): BadgeParam {
  if (!isTable(input)) throw new Refused(`${what}’s params are tables, as [[badges.actions.params]].`)
  const name = input.name
  if (typeof name !== 'string' || !PARAM_NAME.test(name)) throw new Refused(`${what}’s params each need a name of lowercase letters, digits and underscores.`)
  const own = `${what}’s ${name} param`
  known(input, PARAM_KEYS, own)
  if (TAKEN_NAMES.has(name)) throw new Refused(`${own} is named for a value every command already has as {${name}}. Give it another name.`)
  const label = text(input, 'label', `${own}’s label`) || spoken(name)
  if (input.type != null && input.type !== 'text' && input.type !== 'boolean') throw new Refused(`${own}’s type is "text" or "boolean".`)
  if (input.type === 'boolean') {
    if (input.choices != null || input.required != null) throw new Refused(`${own} is a boolean, which takes no choices and is never required.`)
    if (input.default != null && typeof input.default !== 'boolean') throw new Refused(`${own}’s default is true or false.`)
    return { name, label, type: 'boolean', default: input.default === true, flag: text(input, 'flag', `${own}’s flag`) || null }
  }
  if (input.flag != null) throw new Refused(`${own} has a flag, which only a boolean param takes.`)
  if (input.required != null && typeof input.required !== 'boolean') throw new Refused(`${own}’s required is true or false.`)
  const choices = input.choices ?? null
  if (choices != null && (!Array.isArray(choices) || !choices.length || !choices.every((choice) => typeof choice === 'string' && choice.trim()))) {
    throw new Refused(`${own}’s choices are a list of text.`)
  }
  const given = text(input, 'default', `${own}’s default`)
  if (choices && given && !choices.includes(given)) throw new Refused(`${own}’s default, ${given}, isn’t one of its choices.`)
  const fallback = choices ? (given || (choices[0] as string)) : given
  return { name, label, type: 'text', default: fallback, choices: choices as string[] | null, required: input.required === true }
}

function params(input: unknown, what: string, uses: string[]): BadgeParam[] {
  const list = input ?? []
  if (!Array.isArray(list)) throw new Refused(`${what}’s params are tables, as [[badges.actions.params]].`)
  if (list.length > MAX_PARAMS) throw new Refused(`${what} has more than ${MAX_PARAMS} params.`)
  const made = list.map((each) => param(each, what))
  const twice = made.find((each, i) => made.findIndex((other) => other.name === each.name) !== i)
  if (twice) throw new Refused(`${what} has two params named ${twice.name}.`)
  const unused = made.find((each) => !uses.some((text) => text.includes(`{${each.name}}`)))
  if (unused) throw new Refused(`${what} never uses its ${unused.name} param. Put {${unused.name}} where it goes.`)
  return made
}

function action(input: unknown, badge: string, index: number): BadgeAction {
  if (!isTable(input)) throw new Refused(`${badge}’s actions are tables, as [[badges.actions]].`)
  const label = text(input, 'label', `${badge}’s action label`)
  if (!label) throw new Refused(`${badge}’s action ${index + 1} needs a label.`)
  const what = `${badge}’s ${label} action`
  known(input, ACTION_KEYS, what)
  const command = text(input, 'command', `${what}’s command`)
  const workflow = text(input, 'workflow', `${what}’s workflow`)
  if (command && workflow) throw new Refused(`${what} has a command and a workflow. Give it one.`)
  if (!command && !workflow) throw new Refused(`${what} needs a command or a workflow.`)
  if (command && input.inputs != null) throw new Refused(`${what} has inputs, which only a workflow takes.`)
  const id = idOf(input, label, what)
  if (command) return { id, label, params: params(input.params, what, [command]), command }
  const inputs = input.inputs ?? {}
  if (!isTable(inputs)) throw new Refused(`${what}’s inputs are a table, as inputs = { name = "value" }.`)
  const odd = Object.entries(inputs).find(([, value]) => !['string', 'number', 'boolean'].includes(typeof value))
  if (odd) throw new Refused(`${what}’s ${odd[0]} input is text, a number, or true or false.`)
  const texts = Object.values(inputs).filter((value): value is string => typeof value === 'string')
  return { id, label, params: params(input.params, what, texts), workflow, inputs: inputs as Record<string, BadgeInput> }
}

/** The badge `needs` names, by its id alone for while it's green, or as a table with the tones it shows during. */
function needs(input: unknown, label: string): BadgeNeeds | null {
  if (input == null) return null
  const table = typeof input === 'string' ? { badge: input } : input
  const shape = `${label}’s needs is a badge’s id, or a table as needs = { badge = "review-app", tones = ["success", "error"] }.`
  if (!isTable(table)) throw new Refused(shape)
  known(table, NEEDS_KEYS, `${label}’s needs`)
  if (typeof table.badge !== 'string' || !ID.test(table.badge)) throw new Refused(shape)
  const tones = table.tones ?? ['success']
  if (!Array.isArray(tones) || !tones.length || !tones.every((tone) => BADGE_TONES.includes(tone))) {
    throw new Refused(`${label}’s needs tones are a list of success, error, warn and info.`)
  }
  return { badge: table.badge, tones: [...new Set(tones as BadgeTone[])] }
}

/** Whether a personal badge's `projects` names `project`, by its GitHub repo or its name. */
function forProject(input: unknown, label: string, project: Project): boolean {
  if (input == null) return true
  const names = typeof input === 'string' ? [input] : input
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) throw new Refused(`${label}’s projects are a list of GitHub repos or project names.`)
  const ours = [project.githubRepo, project.name].filter((name): name is string => !!name).map((name) => name.toLowerCase())
  return names.some((name) => ours.includes(name.trim().toLowerCase()))
}

/** One badge as its file has it, or null when it's a personal badge for other projects. */
function badge(input: unknown, index: number, source: BadgeSource, project: Project): Badge | null {
  if (!isTable(input)) throw new Refused(`Badge ${index + 1} is a table, as [[badges]].`)
  const label = text(input, 'label', `Badge ${index + 1}’s label`)
  if (!label) throw new Refused(`Badge ${index + 1} needs a label.`)
  known(input, BADGE_KEYS, label)
  if (source === 'repo' && input.projects != null) throw new Refused(`${label} names projects, which only a personal badge does. The repo’s badges are its own.`)
  if (!forProject(input.projects, label, project)) return null

  const shows = input.shows ?? 'all'
  if (!SHOWS.includes(shows as BadgeShows)) throw new Refused(`${label}’s shows is "all" or "pr".`)
  const url = text(input, 'link', `${label}’s link`)
  const command = text(input, 'link_command', `${label}’s link_command`)
  if (url && command) throw new Refused(`${label} has a link and a link_command. Give it one.`)
  if (url && !/^https?:\/\/\S/i.test(url)) throw new Refused(`${label}’s link starts with http:// or https://.`)
  if (input.check != null && input.check !== 'link') throw new Refused(`${label}’s check is "link". For a command, give it a status.`)
  const status = text(input, 'status', `${label}’s status`)
  if (input.check && status) throw new Refused(`${label} has a check and a status. Give it one.`)
  if (input.check && !url && !command) throw new Refused(`${label} checks its link, but has no link or link_command.`)

  const actions = input.actions ?? []
  if (!Array.isArray(actions)) throw new Refused(`${label}’s actions are tables, as [[badges.actions]].`)
  if (actions.length > MAX_ACTIONS) throw new Refused(`${label} has more than ${MAX_ACTIONS} actions.`)
  const made = actions.map((each, i) => action(each, label, i))
  const twice = made.find((each, i) => made.findIndex((other) => other.id === each.id) !== i)
  if (twice) throw new Refused(`${label} has two actions with the id ${twice.id}. Give one of them another id.`)

  const id = idOf(input, label, label)
  const needed = needs(input.needs, label)
  if (needed?.badge === id) throw new Refused(`${label} needs itself. Name another badge.`)
  return {
    id,
    label,
    source,
    shows: shows as BadgeShows,
    linkKind: url ? 'url' : command ? 'command' : 'none',
    link: url || command,
    check: input.check ? 'link' : status ? 'command' : 'none',
    checkCommand: status,
    needs: needed,
    actions: made,
  }
}

/** The badges a file's text holds for `project`, each checked on its own, and what it couldn't use. */
export function parseBadgeFile(text: string, source: BadgeSource, project: Project): { badges: Badge[]; problems: BadgeProblem[] } {
  const problems: BadgeProblem[] = []
  const refuse = (message: string) => ({ badges: [], problems: [{ source, message }] })
  let doc: Record<string, unknown>
  try {
    doc = parse(text)
  } catch (error) {
    const line = (error as { line?: number }).line
    const why = messageOf(error).split('\n')[0]!.replace(/^Invalid TOML document: /, '')
    return refuse(`It isn’t valid TOML${line ? ` at line ${line}` : ''}: ${why}.`)
  }
  const extra = Object.keys(doc).find((key) => key !== 'badges')
  if (extra) return refuse(`It has ${extra}, but a badge file holds only [[badges]].`)
  const list = doc.badges ?? []
  if (!Array.isArray(list)) return refuse('Its badges are tables, as [[badges]].')
  const badges = list.flatMap((input, index) => {
    try {
      return badge(input, index, source, project) ?? []
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      problems.push({ source, message: error.message })
      return []
    }
  })
  return { badges, problems }
}

/** The branch the repo's badges are read from: the base remote's copy of the default branch when there is one. */
async function defaultRef(git: Pick<Git, 'tryRun'>, project: Project): Promise<string> {
  const remote = `${project.baseRemote}/${project.defaultBranch}`
  const found = await git.tryRun(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}`])
  return found ? remote : project.defaultBranch
}

function readPersonal(path: string): { text: string | null; problem: string | null } {
  try {
    return { text: readFileSync(path, 'utf8'), problem: null }
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    return { text: null, problem: missing ? null : `It couldn’t be read. ${messageOf(error)}` }
  }
}

/**
 * A project's badges: the repo's `.gouda/badges.toml` as its default branch has it, then the personal file's
 * for the project. A personal badge with a repo badge's id gives way to it. Past 12 badges, the rest are left out, and
 * so is a badge that needs one the project hasn't got, or one with no status or that needs another itself.
 */
export async function readBadges(project: Project, git: Pick<Git, 'tryRun'>, home: string): Promise<ProjectBadges> {
  const ref = await defaultRef(git, project)
  const repoText = await git.tryRun(project.repoPath, ['cat-file', 'blob', `${ref}:${REPO_BADGES}`])
  const path = personalBadges(home)
  const personal = readPersonal(path)
  const repo = repoText == null ? { badges: [], problems: [] } : parseBadgeFile(repoText, 'repo', project)
  const user = personal.text == null ? { badges: [], problems: [] } : parseBadgeFile(personal.text, 'user', project)
  const problems = [...repo.problems, ...user.problems]
  if (personal.problem) problems.push({ source: 'user', message: personal.problem })

  const badges: Badge[] = []
  for (const each of [...repo.badges, ...user.badges]) {
    const taken = badges.find((other) => other.id === each.id)
    if (taken) problems.push({ source: each.source, message: `${each.label} has the id ${each.id}, as ${taken.label} does. Give one of them another id.` })
    else if (badges.length === MAX_BADGES) problems.push({ source: each.source, message: `${each.label} is left out, as a project shows up to ${MAX_BADGES} badges.` })
    else badges.push(each)
  }
  const usable = badges.filter((each) => {
    if (!each.needs) return true
    const needed = badges.find((other) => other.id === each.needs!.badge)
    const why = !needed
      ? `${each.label} needs ${each.needs.badge}, which isn’t one of the project’s badges.`
      : needed.needs
        ? `${each.label} needs ${needed.label}, which needs another badge itself. Name one that needs none.`
        : needed.check === 'none'
          ? `${each.label} needs ${needed.label}, which has no status to go by.`
          : null
    if (why) problems.push({ source: each.source, message: why })
    return !why
  })
  return { badges: usable, problems, files: { repo: { path: REPO_BADGES, ref }, user: { path } } }
}

/** What a new personal badge file says: how a badge for the project is written, commented out. */
export function personalTemplate(project: Project): string {
  const name = project.githubRepo ?? project.name
  return `# Your own badges in the title bar of your worktrees, beside any the repo has in .gouda/badges.toml.
# Commands run in the worktree. They and links can use {pr_number}, {pr_url}, {branch}, {path} and {repo},
# and status commands and actions the badge's link as {url}. Commands also get them as GOUDA_PR_NUMBER, GOUDA_URL and so on.
# A status command's last line is the badge's status, green when it exits 0 and red when not, or a line like
# {"text": "standard-6", "tone": "info"} gives both. The tones are success, error, warn and info.

# [[badges]]
# label = "Review app"
# projects = ["${name}"]
# shows = "pr"
# link = "https://myapp-pr-{pr_number}.herokuapp.com"
# check = "link"
#
# [[badges.actions]]
# label = "Restart"
# command = "heroku ps:restart -a myapp-pr-{pr_number}"
#
# [[badges.actions]]
# label = "Scale"
# command = "myapp scale {pr_number} --dynos={dynos} {wait}"
#
# [[badges.actions.params]]
# name = "dynos"
# default = "2"
#
# [[badges.actions.params]]
# name = "wait"
# type = "boolean"
# flag = "--wait"
`
}
