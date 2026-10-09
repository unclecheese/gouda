import type { ChangesApi } from './api.ts'

/** How long a fetch counts as fresh when Changes opens. */
export const FETCH_FRESH_MS = 60_000
/** How often Changes fetches while it's showing. */
export const FETCH_EVERY_MS = 5 * 60_000

/** When a worktree last fetched, and why the last background fetch failed, if it did. */
export type Fetched = { at: number; failed: string | null }

const records = new WeakMap<ChangesApi, Map<string, Fetched>>()

/** Each worktree's last fetch, kept for as long as the api client lives. */
export function fetchedOf(api: ChangesApi): Map<string, Fetched> {
  let record = records.get(api)
  if (!record) records.set(api, (record = new Map()))
  return record
}
