import { PERMISSION_MODES, type Settings } from '@gouda/protocol/domain.ts'
import type { Database } from './db.ts'
import type { EventBus } from './events.ts'
import { badRequest } from './http.ts'

const KEYS = ['claudePath', 'createWorktreeCommand', 'removeWorktreeCommand', 'sweepMergedWorktrees', 'needsInputSound', 'dockerConfirmDestructive', 'dockerShowStopped', 'keepAwake', 'browserPath', 'claudePermissionMode', 'notifyNeedsInput', 'notifyFinished', 'notifyError', 'dockBadge', 'globalContext'] as const satisfies Array<keyof Settings>
const BOOLEANS: ReadonlySet<string> = new Set(['sweepMergedWorktrees', 'needsInputSound', 'dockerConfirmDestructive', 'dockerShowStopped', 'keepAwake', 'notifyNeedsInput', 'notifyFinished', 'notifyError', 'dockBadge'])
const CHOICES: Partial<Record<keyof Settings, readonly string[]>> = { claudePermissionMode: PERMISSION_MODES.map((m) => m.id) }

export class SettingsStore {
  readonly #db: Database
  readonly #events: EventBus

  constructor(db: Database, events: EventBus) {
    this.#db = db
    this.#events = events
  }

  get(): Settings {
    const rows = this.#db.all<{ key: string; value: string }>('SELECT key, value FROM settings')
    const stored = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]))
    return Object.fromEntries(KEYS.map((k) => [k, stored[k] ?? null])) as Settings
  }

  patch(input: Record<string, unknown>): Settings {
    for (const key of Object.keys(input)) {
      if (!(KEYS as readonly string[]).includes(key)) throw badRequest('unknown_setting', `Unknown setting: ${key}`)
      if (BOOLEANS.has(key) && input[key] != null && typeof input[key] !== 'boolean') throw badRequest('invalid_setting', `${key} must be true or false.`)
      const choices = CHOICES[key as keyof Settings]
      if (choices && input[key] != null && input[key] !== '' && !choices.includes(input[key] as string)) throw badRequest('invalid_setting', `${key} must be one of ${choices.join(', ')}.`)
    }
    this.#db.transaction(() => {
      for (const [key, raw] of Object.entries(input)) {
        const value = typeof raw === 'string' ? raw.trim() || null : raw ?? null
        if (value === null) this.#db.run('DELETE FROM settings WHERE key = ?', key)
        else this.#db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value))
      }
    })
    const settings = this.get()
    this.#events.publish('settings:changed', settings)
    return settings
  }
}
