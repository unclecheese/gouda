import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Project } from '@gouda/protocol/domain.ts'
import { openDatabase } from '@gouda/server/db.ts'
import type { BadgeCheck, BadgeLinkKind, BadgeShows } from '../contract.ts'
import { personalBadges } from './files.ts'

const LEGACY_FILE = 'badges.sqlite'
const MIGRATIONS = [
  `CREATE TABLE project_badges (
    project_id TEXT PRIMARY KEY,
    badges TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
]

type LegacyBadge = { id: string; label: string; shows: BadgeShows; linkKind: BadgeLinkKind; link: string; check: BadgeCheck; checkCommand: string; actions: Array<{ label: string; command: string }> }

// oxlint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/

/** A TOML string for `value`: literal when it can be, so a command's quotes and backslashes read as written. */
export function tomlString(value: string): string {
  if (!CONTROL.test(value) && !value.includes('\n') && !value.includes("'")) return `'${value}'`
  if (!CONTROL.test(value) && !value.includes("'''") && !value.startsWith('\n') && !value.endsWith("'")) return `'''${value}'''`
  return JSON.stringify(value)
}

function badgeToml(badge: LegacyBadge, project: string): string {
  const lines = ['[[badges]]', `id = ${tomlString(badge.id)}`, `label = ${tomlString(badge.label)}`, `projects = [${tomlString(project)}]`]
  if (badge.shows !== 'all') lines.push(`shows = ${tomlString(badge.shows)}`)
  if (badge.linkKind === 'url') lines.push(`link = ${tomlString(badge.link)}`)
  if (badge.linkKind === 'command') lines.push(`link_command = ${tomlString(badge.link)}`)
  if (badge.check === 'link') lines.push(`check = 'link'`)
  if (badge.check === 'command') lines.push(`status = ${tomlString(badge.checkCommand)}`)
  for (const action of badge.actions) lines.push('', '[[badges.actions]]', `label = ${tomlString(action.label)}`, `command = ${tomlString(action.command)}`)
  return `${lines.join('\n')}\n`
}

/**
 * Badges saved in Project settings before they moved to files: each project's go to the end of the personal file, kept
 * to that project by its GitHub repo or name and keeping their ids, and the old database is put aside beside itself.
 */
export function moveLegacyBadges(dataDir: string, home: string, project: (id: string) => Project | null): void {
  const file = join(dataDir, LEGACY_FILE)
  if (!existsSync(file)) return
  const db = openDatabase(dataDir, LEGACY_FILE, MIGRATIONS)
  let rows: Array<{ project_id: string; badges: string }>
  try {
    rows = db.all('SELECT project_id, badges FROM project_badges ORDER BY updated_at')
  } finally {
    db.close()
  }
  const blocks = rows.flatMap((row) => {
    const found = project(row.project_id)
    return found ? (JSON.parse(row.badges) as LegacyBadge[]).map((badge) => badgeToml(badge, found.githubRepo ?? found.name)) : []
  })
  if (blocks.length) {
    const path = personalBadges(home)
    mkdirSync(dirname(path), { recursive: true })
    const before = existsSync(path) ? readFileSync(path, 'utf8') : ''
    const gap = before ? (before.endsWith('\n') ? '\n' : '\n\n') : ''
    writeFileSync(path, `${before}${gap}${blocks.join('\n')}`)
  }
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(file + suffix)) renameSync(file + suffix, `${file}.migrated${suffix}`)
  }
}
