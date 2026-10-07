import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { runCommand, stripAnsi } from './command.ts'

const ENV_LINE = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$/
const COMMAND_TIMEOUT_MS = 15_000
const COMMAND_MAX_OUTPUT = 1 << 20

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
 * The last non-empty line the command prints on stdout, ANSI codes stripped. Null when it exits
 * non-zero, prints nothing, outlives the timeout or prints more than the output cap.
 */
export async function commandUrl(command: string, worktree: Worktree, env: NodeJS.ProcessEnv): Promise<string | null> {
  const result = await runCommand(command, worktree.path, env, { timeoutMs: COMMAND_TIMEOUT_MS, maxOutput: COMMAND_MAX_OUTPUT })
  if (!('stdout' in result)) return null
  return stripAnsi(result.stdout).split('\n').map((line) => line.trim()).filter(Boolean).at(-1) ?? null
}

/**
 * The worktree's database URL: the project's connection URL command, then its `.env`, then the
 * service's environment. A command that fails falls through. Read afresh on every call, and never stored.
 */
export async function connectionUrl(worktree: Worktree, env: NodeJS.ProcessEnv, urlCommand: string): Promise<string | null> {
  const fromCommand = urlCommand.trim() ? await commandUrl(urlCommand, worktree, env) : null
  return fromCommand ?? (await envFileUrl(worktree)) ?? (env.DATABASE_URL?.trim() || null)
}

/** Whether the worktree has anything to connect with, without running the command. */
export async function hasConnectionSource(worktree: Worktree, env: NodeJS.ProcessEnv, urlCommand: string): Promise<boolean> {
  return !!urlCommand.trim() || (await envFileUrl(worktree)) !== null || !!env.DATABASE_URL?.trim()
}
