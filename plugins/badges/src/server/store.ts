import { randomUUID } from 'node:crypto'
import { openDatabase, type Database } from '@gouda/server/db.ts'
import { badRequest } from '@gouda/server/http.ts'
import type { Badge, BadgeAction, BadgeCheck, BadgeLinkKind, BadgeShows } from '../contract.ts'

// Append-only, like the service's own list.
const MIGRATIONS: string[] = [
  `CREATE TABLE project_badges (
    project_id TEXT PRIMARY KEY,
    badges TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
]

const MAX_BADGES = 12
const MAX_ACTIONS = 8
const LABEL_CAP = 40
const TEXT_CAP = 4000
const SHOWS: readonly BadgeShows[] = ['all', 'pr']
const LINK_KINDS: readonly BadgeLinkKind[] = ['none', 'url', 'command']
const CHECKS: readonly BadgeCheck[] = ['none', 'link', 'command']
const ID = /^[a-z0-9-]{1,40}$/

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const newId = () => randomUUID().slice(0, 8)

function text(value: unknown, what: string, cap: number): string {
  if (value == null) return ''
  if (typeof value !== 'string') throw badRequest('invalid_badge', `${what} must be text.`)
  if (value.length > cap) throw badRequest('too_long', `${what} is longer than ${cap} characters.`)
  return value.trim()
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  if (!allowed.includes(value as T)) throw badRequest('invalid_badge', `${what} is ${allowed.slice(0, -1).join(', ')} or ${allowed.at(-1)}.`)
  return value as T
}

function id(value: unknown): string {
  if (value == null || value === '') return newId()
  if (typeof value !== 'string' || !ID.test(value)) throw badRequest('invalid_badge', 'A badge or action id is lowercase letters, digits and dashes.')
  return value
}

function action(input: unknown, badge: string, index: number): BadgeAction {
  if (!isObject(input)) throw badRequest('invalid_badge', `${badge}’s actions are objects.`)
  const label = text(input.label, `${badge}’s action label`, LABEL_CAP)
  if (!label) throw badRequest('invalid_badge', `${badge}’s action ${index + 1} needs a label.`)
  const command = text(input.command, `${label}’s command`, TEXT_CAP)
  if (!command) throw badRequest('invalid_badge', `${badge}’s ${label} needs a command.`)
  return { id: id(input.id), label, command }
}

function badge(input: unknown, index: number): Badge {
  if (!isObject(input)) throw badRequest('invalid_badge', 'Each badge is an object.')
  const label = text(input.label, 'A badge’s label', LABEL_CAP)
  if (!label) throw badRequest('invalid_badge', `Badge ${index + 1} needs a label.`)
  const linkKind = oneOf(input.linkKind ?? 'none', LINK_KINDS, `${label}’s link`)
  const link = linkKind === 'none' ? '' : text(input.link, `${label}’s link`, TEXT_CAP)
  if (linkKind === 'url' && !/^https?:\/\/\S/i.test(link)) throw badRequest('invalid_badge', `${label}’s link starts with http:// or https://.`)
  if (linkKind === 'command' && !link) throw badRequest('invalid_badge', `Give the command that prints ${label}’s link.`)
  const check = oneOf(input.check ?? 'none', CHECKS, `${label}’s check`)
  if (check === 'link' && linkKind === 'none') throw badRequest('invalid_badge', `${label} has no link to check.`)
  const checkCommand = check === 'command' ? text(input.checkCommand, `${label}’s check command`, TEXT_CAP) : ''
  if (check === 'command' && !checkCommand) throw badRequest('invalid_badge', `Give the command that checks ${label}.`)
  const actions = input.actions ?? []
  if (!Array.isArray(actions)) throw badRequest('invalid_badge', `${label}’s actions are a list.`)
  if (actions.length > MAX_ACTIONS) throw badRequest('invalid_badge', `${label} has more than ${MAX_ACTIONS} actions.`)
  return {
    id: id(input.id),
    label,
    shows: oneOf(input.shows ?? 'all', SHOWS, `${label}’s worktrees`),
    linkKind,
    link,
    check,
    checkCommand,
    actions: actions.map((each, i) => action(each, label, i)),
  }
}

/** A project's badges from a `PUT` body, each given an id it lacks. Anything a badge couldn't use is refused. */
export function parseBadges(input: unknown): Badge[] {
  if (!isObject(input) || !Array.isArray(input.badges)) throw badRequest('invalid_badge', 'Send the badges as { badges: [...] }.')
  if (input.badges.length > MAX_BADGES) throw badRequest('invalid_badge', `A project has up to ${MAX_BADGES} badges.`)
  const badges = input.badges.map(badge)
  const ids = badges.flatMap((each) => [each.id, ...each.actions.map((a) => `${each.id}/${a.id}`)])
  if (new Set(ids).size !== ids.length) throw badRequest('invalid_badge', 'Two badges, or two of a badge’s actions, share an id.')
  return badges
}

/** The Badges plugin's own SQLite file: each project's badges. */
export class BadgeStore {
  readonly db: Database

  constructor(dataDir: string) {
    this.db = openDatabase(dataDir, 'badges.sqlite', MIGRATIONS)
  }

  badges(projectId: string): Badge[] {
    const row = this.db.get<{ badges: string }>('SELECT badges FROM project_badges WHERE project_id = ?', projectId)
    return row ? (JSON.parse(row.badges) as Badge[]) : []
  }

  write(projectId: string, badges: Badge[]): void {
    this.db.run(
      `INSERT INTO project_badges (project_id, badges, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET badges = excluded.badges, updated_at = excluded.updated_at`,
      projectId, JSON.stringify(badges), Date.now(),
    )
  }

  forgetProject(projectId: string): void {
    this.db.run('DELETE FROM project_badges WHERE project_id = ?', projectId)
  }

  close(): void {
    this.db.close()
  }
}
