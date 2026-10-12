import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { conflict, HttpError } from '@gouda/server/http.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import { urlSourceLabel, type DatabaseUrlSource } from '../contract.ts'
import { runCommand, stripAnsi, type CommandResult } from './command.ts'

const ENV_LINE = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$/
const COMMAND_TIMEOUT_MS = 15_000
const COMMAND_MAX_OUTPUT = 1 << 20

/** A worktree's connection URL, where it came from, and the parts of it the tool may show. */
export type ConnectionTarget = { url: string; source: DatabaseUrlSource; host: string; port: number; user: string; database: string }

const urlFailed = (source: DatabaseUrlSource, detail: string) =>
  new HttpError(422, 'database_url_failed', `Couldn't work out the connection URL from ${urlSourceLabel(source)}.`, { source, detail })

const commandFailure = (result: Exclude<CommandResult, { stdout: string }>): string => {
  switch (result.error) {
    case 'exit':
      return `The command exited with code ${result.code}.`
    case 'timeout':
      return `The command took longer than ${COMMAND_TIMEOUT_MS / 1000} seconds.`
    case 'too_large':
      return 'The command printed more than 1 MiB.'
    case 'spawn':
      return "The command couldn't start."
  }
}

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

/**
 * The last non-empty line the command prints on stdout, ANSI codes stripped. A `database_url_failed` refusal when
 * it exits non-zero, prints nothing, outlives the timeout or prints more than the output cap.
 */
export async function commandUrl(command: string, worktree: Worktree, env: NodeJS.ProcessEnv, processes?: ProcessRegistry): Promise<string> {
  const result = await runCommand(command, worktree.path, env, { timeoutMs: COMMAND_TIMEOUT_MS, maxOutput: COMMAND_MAX_OUTPUT }, processes)
  if (!('stdout' in result)) throw urlFailed('command', commandFailure(result))
  const line = stripAnsi(result.stdout).split('\n').map((line) => line.trim()).filter(Boolean).at(-1)
  if (!line) throw urlFailed('command', 'The command printed nothing.')
  return line
}

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** A `postgres://` URL's host, port, user and database, with the driver's defaults for those it leaves out. Null for any other text. */
export function urlParts(url: string): Pick<ConnectionTarget, 'host' | 'port' | 'user' | 'database'> | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return null
  const user = decoded(parsed.username) || pg.defaults.user || ''
  return {
    host: parsed.searchParams.get('host') || decoded(parsed.hostname) || 'localhost',
    port: Number(parsed.port) || 5432,
    user,
    database: decoded(parsed.pathname.slice(1)) || user,
  }
}

/**
 * The worktree's database URL: the project's connection URL command when it has one, else its `.env`, else the
 * service's environment. A command that fails is refused rather than passed over. Read afresh on every call, and never stored.
 */
export async function connectionUrl(worktree: Worktree, env: NodeJS.ProcessEnv, urlCommand: string, processes?: ProcessRegistry): Promise<ConnectionTarget> {
  const found = await findUrl(worktree, env, urlCommand, processes)
  if (!found) throw conflict('no_database', "No database found. Set a connection URL command in Project settings, or add DATABASE_URL to the worktree's .env.")
  const parts = urlParts(found.url)
  if (!parts) throw urlFailed(found.source, "It isn't a postgres:// URL.")
  return { ...found, ...parts }
}

async function findUrl(
  worktree: Worktree,
  env: NodeJS.ProcessEnv,
  urlCommand: string,
  processes?: ProcessRegistry,
): Promise<{ url: string; source: DatabaseUrlSource } | null> {
  if (urlCommand.trim()) return { url: await commandUrl(urlCommand, worktree, env, processes), source: 'command' }
  const fromFile = await envFileUrl(worktree)
  if (fromFile) return { url: fromFile, source: 'env-file' }
  const fromEnv = env.DATABASE_URL?.trim()
  return fromEnv ? { url: fromEnv, source: 'environment' } : null
}

/** Whether the worktree has anything to connect with, without running the command. */
export async function hasConnectionSource(worktree: Worktree, env: NodeJS.ProcessEnv, urlCommand: string): Promise<boolean> {
  return !!urlCommand.trim() || (await envFileUrl(worktree)) !== null || !!env.DATABASE_URL?.trim()
}
