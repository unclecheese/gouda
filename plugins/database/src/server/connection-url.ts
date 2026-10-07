import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Worktree } from '@gouda/protocol/domain.ts'

const ENV_LINE = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$/

/** `DATABASE_URL` from the worktree's `.env`, with optional `export` and quotes. */
export async function envFileUrl(worktree: Worktree): Promise<string | null> {
  const text = await readFile(join(worktree.path, '.env'), 'utf8').catch(() => '')
  for (const line of text.split('\n')) {
    let value = ENV_LINE.exec(line)?.[1]
    if (value === undefined) continue
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    if (value) return value
  }
  return null
}

/** The worktree's database URL: its `.env`, then the service's environment. Read afresh on every call, and never stored. */
export async function connectionUrl(worktree: Worktree, env: NodeJS.ProcessEnv): Promise<string | null> {
  return (await envFileUrl(worktree)) ?? (env.DATABASE_URL?.trim() || null)
}
