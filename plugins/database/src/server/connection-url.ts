import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Worktree } from '@gouda/protocol/domain.ts'

const ENV_LINE = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$/
// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[A-Za-z]|\(B)/g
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
export function commandUrl(command: string, worktree: Worktree, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    // Its own process group, so a timeout or runaway output kills the whole pipeline, not just bash.
    const child = spawn('bash', ['-lc', command], { cwd: worktree.path, env, stdio: ['ignore', 'pipe', 'ignore'], detached: true })
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const settle = (url: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(url)
    }
    const fail = () => {
      settle(null)
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
    }
    const timer = setTimeout(fail, COMMAND_TIMEOUT_MS)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > COMMAND_MAX_OUTPUT) fail()
      else chunks.push(chunk)
    })
    child.on('error', () => settle(null))
    child.on('close', (code) => {
      if (code !== 0) return settle(null)
      const lines = Buffer.concat(chunks).toString('utf8').replace(ANSI, '').split('\n').map((line) => line.trim())
      settle(lines.filter(Boolean).at(-1) ?? null)
    })
  })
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
