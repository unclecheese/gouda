import { openDatabase, type Database } from '@gouda/server/db.ts'
import { badRequest } from '@gouda/server/http.ts'
import { DEFAULT_PREVIEW_SETTINGS, type PreviewSettings, type PreviewSource } from '../contract.ts'
import { previewableUrl } from './home.ts'

// Append-only, like the service's own list.
const MIGRATIONS: string[] = [
  `CREATE TABLE preview_settings (
    project_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    url TEXT NOT NULL,
    command TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );`,
]

type SettingsRow = { source: PreviewSource; url: string; command: string }

const TEXT_CAPS = { url: 2000, command: 4000 } as const
const SOURCES: readonly PreviewSource[] = ['dev-server', 'url', 'command']

/** `current` with the fields in `input` applied. Oversized text is refused, never truncated. */
export function patchPreviewSettings(current: PreviewSettings, input: unknown): PreviewSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('invalid_setting', 'Send the settings to change as an object.')
  const next = { ...current }
  for (const [key, value] of Object.entries(input)) {
    if (key === 'source') {
      if (!SOURCES.includes(value as PreviewSource)) throw badRequest('invalid_setting', 'source is dev-server, url or command.')
      next.source = value as PreviewSource
    } else if (key in TEXT_CAPS) {
      const cap = TEXT_CAPS[key as keyof typeof TEXT_CAPS]
      if (typeof value !== 'string') throw badRequest('invalid_setting', `${key} must be text.`)
      if (value.length > cap) throw badRequest('too_long', `${key} is longer than ${cap} characters.`)
      next[key as keyof typeof TEXT_CAPS] = value.trim()
    } else {
      throw badRequest('unknown_setting', `Unknown setting: ${key}`)
    }
  }
  if (next.source === 'url' && !previewableUrl(next.url)) throw badRequest('invalid_setting', 'A preview URL starts with http:// or https://, without a username or password.')
  if (next.source === 'command' && !next.command) throw badRequest('invalid_setting', 'Give the command that prints the preview’s URL.')
  return next
}

/** The Preview tool's own SQLite file: each project's settings. */
export class PreviewStore {
  readonly db: Database

  constructor(dataDir: string) {
    this.db = openDatabase(dataDir, 'preview.sqlite', MIGRATIONS)
  }

  settings(projectId: string): PreviewSettings {
    const row = this.db.get<SettingsRow>('SELECT * FROM preview_settings WHERE project_id = ?', projectId)
    return row ? { source: row.source, url: row.url, command: row.command } : { ...DEFAULT_PREVIEW_SETTINGS }
  }

  writeSettings(projectId: string, settings: PreviewSettings): void {
    this.db.run(
      `INSERT INTO preview_settings (project_id, source, url, command, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET source = excluded.source, url = excluded.url, command = excluded.command, updated_at = excluded.updated_at`,
      projectId, settings.source, settings.url, settings.command, Date.now(),
    )
  }

  forgetProject(projectId: string): void {
    this.db.run('DELETE FROM preview_settings WHERE project_id = ?', projectId)
  }

  close(): void {
    this.db.close()
  }
}
