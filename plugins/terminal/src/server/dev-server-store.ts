import { openDatabase, type Database } from '@gouda/server/db.ts'
import { badRequest } from '@gouda/server/http.ts'
import {
  DEFAULT_DEV_SERVER_SETTINGS,
  MAX_READY_TIMEOUT_SECONDS,
  MIN_READY_TIMEOUT_SECONDS,
  type DevServerSettings,
  type DevServerUrlMode,
} from '../contract.ts'
import { leadingSlash } from './url-path.ts'

// Append-only, like the service's own list.
const MIGRATIONS: string[] = [
  `CREATE TABLE dev_server_settings (
    project_id TEXT PRIMARY KEY,
    command TEXT NOT NULL,
    url_mode TEXT NOT NULL,
    url TEXT NOT NULL,
    ready_path TEXT NOT NULL,
    ready_timeout_seconds INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE dev_server_ports (
    worktree_id TEXT PRIMARY KEY,
    port INTEGER NOT NULL UNIQUE
  );`,
  `ALTER TABLE dev_server_settings ADD COLUMN url_command TEXT NOT NULL DEFAULT '';`,
]

type SettingsRow = { command: string; url_mode: DevServerUrlMode; url: string; url_command: string; ready_path: string; ready_timeout_seconds: number }

const TEXT_CAPS = { command: 4000, url: 2000, urlCommand: 4000, readyPath: 1000 } as const
const MODES: readonly DevServerUrlMode[] = ['port', 'detect', 'fixed', 'command']

/** `current` with the fields in `input` applied. Oversized text is refused, never truncated. */
export function patchDevServerSettings(current: DevServerSettings, input: unknown): DevServerSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('invalid_setting', 'Send the settings to change as an object.')
  const next = { ...current }
  for (const [key, value] of Object.entries(input)) {
    if (key === 'urlMode') {
      if (!MODES.includes(value as DevServerUrlMode)) throw badRequest('invalid_setting', 'urlMode is port, detect, fixed or command.')
      next.urlMode = value as DevServerUrlMode
    } else if (key === 'readyTimeoutSeconds') {
      if (!Number.isInteger(value) || (value as number) < MIN_READY_TIMEOUT_SECONDS || (value as number) > MAX_READY_TIMEOUT_SECONDS) {
        throw badRequest('invalid_setting', `readyTimeoutSeconds is a whole number from ${MIN_READY_TIMEOUT_SECONDS} to ${MAX_READY_TIMEOUT_SECONDS}.`)
      }
      next.readyTimeoutSeconds = value as number
    } else if (key in TEXT_CAPS) {
      const cap = TEXT_CAPS[key as keyof typeof TEXT_CAPS]
      if (typeof value !== 'string') throw badRequest('invalid_setting', `${key} must be text.`)
      if (value.length > cap) throw badRequest('too_long', `${key} is longer than ${cap} characters.`)
      next[key as keyof typeof TEXT_CAPS] = value.trim()
    } else {
      throw badRequest('unknown_setting', `Unknown setting: ${key}`)
    }
  }
  if (next.urlMode === 'fixed' && next.command && !/^https?:\/\/\S+$/.test(next.url)) throw badRequest('invalid_setting', 'A fixed URL starts with http:// or https://.')
  if (next.urlMode === 'command' && next.command && !next.urlCommand) throw badRequest('invalid_setting', 'Give the command that prints the URL.')
  next.readyPath = leadingSlash(next.readyPath)
  return next
}

/** The terminal plugin's own SQLite file: each project's dev server, and the port each worktree's runs on. */
export class DevServerStore {
  readonly db: Database

  constructor(dataDir: string) {
    this.db = openDatabase(dataDir, 'terminal.sqlite', MIGRATIONS)
  }

  settings(projectId: string): DevServerSettings {
    const row = this.db.get<SettingsRow>('SELECT * FROM dev_server_settings WHERE project_id = ?', projectId)
    if (!row) return { ...DEFAULT_DEV_SERVER_SETTINGS }
    return { command: row.command, urlMode: row.url_mode, url: row.url, urlCommand: row.url_command, readyPath: row.ready_path, readyTimeoutSeconds: row.ready_timeout_seconds }
  }

  writeSettings(projectId: string, settings: DevServerSettings): void {
    this.db.run(
      `INSERT INTO dev_server_settings (project_id, command, url_mode, url, url_command, ready_path, ready_timeout_seconds, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET command = excluded.command, url_mode = excluded.url_mode, url = excluded.url,
         url_command = excluded.url_command, ready_path = excluded.ready_path, ready_timeout_seconds = excluded.ready_timeout_seconds,
         updated_at = excluded.updated_at`,
      projectId, settings.command, settings.urlMode, settings.url, settings.urlCommand, settings.readyPath, settings.readyTimeoutSeconds, Date.now(),
    )
  }

  /** The projects with a dev server command. */
  configured(): string[] {
    return this.db.all<{ project_id: string }>("SELECT project_id FROM dev_server_settings WHERE command != '' ORDER BY project_id").map((r) => r.project_id)
  }

  port(worktreeId: string): number | null {
    return this.db.get<{ port: number }>('SELECT port FROM dev_server_ports WHERE worktree_id = ?', worktreeId)?.port ?? null
  }

  /** The ports other worktrees hold. */
  heldPorts(worktreeId: string): Set<number> {
    return new Set(this.db.all<{ port: number }>('SELECT port FROM dev_server_ports WHERE worktree_id != ?', worktreeId).map((r) => r.port))
  }

  /** Records the worktree's port, or returns false when another worktree holds it. */
  writePort(worktreeId: string, port: number): boolean {
    try {
      this.db.run('INSERT INTO dev_server_ports (worktree_id, port) VALUES (?, ?) ON CONFLICT (worktree_id) DO UPDATE SET port = excluded.port', worktreeId, port)
      return true
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed: dev_server_ports.port')) return false
      throw error
    }
  }

  forgetProject(projectId: string): void {
    this.db.run('DELETE FROM dev_server_settings WHERE project_id = ?', projectId)
  }

  forgetWorktree(worktreeId: string): void {
    this.db.run('DELETE FROM dev_server_ports WHERE worktree_id = ?', worktreeId)
  }

  close(): void {
    this.db.close()
  }
}
