import { spawn } from 'node:child_process'
import { track, type ProcessRegistry } from '@gouda/server/processes.ts'

// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[A-Za-z]|\(B)/g

export const stripAnsi = (text: string): string => text.replace(ANSI, '')

/** The last few hundred bytes of `bytes` as trimmed text, marked when it was cut. */
function tail(bytes: Buffer): string {
  const text = stripAnsi(bytes.toString('utf8')).trim()
  if (Buffer.byteLength(text) <= STDERR_TAIL) return text
  return `…${Buffer.from(text).subarray(-STDERR_TAIL).toString('utf8').replace(/^\uFFFD+/, '')}`
}

/** How much of stderr's end a failed command keeps, to say why it failed. */
const STDERR_TAIL = 400

/**
 * A project command's stdout, or why there isn't one: a non-zero exit, with the end of what it printed on stderr, the
 * timeout, too much output, or no shell.
 */
export type CommandResult = { stdout: string } | { error: 'exit'; code: number; stderr: string } | { error: 'timeout' | 'too_large' | 'spawn' }

/** What a project's command runs with: the service's environment, and the registry that tracks it while it runs. */
export type CommandContext = { env: NodeJS.ProcessEnv; processes: ProcessRegistry }

/** Runs a project's command line with `bash -lc` in `cwd`, keeping stdout and the end of stderr. */
export function runCommand(command: string, cwd: string, { env, processes }: CommandContext, limits: { timeoutMs: number; maxOutput: number }): Promise<CommandResult> {
  return new Promise((resolve) => {
    // Its own process group, so a timeout or runaway output kills the whole pipeline, not just bash.
    const child = spawn('bash', ['-lc', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    const { release } = track(processes, child.pid)
    const chunks: Buffer[] = []
    let stderr = Buffer.alloc(0)
    let size = 0
    let settled = false
    const settle = (result: CommandResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      release()
      resolve(result)
    }
    const kill = (error: 'timeout' | 'too_large') => {
      settle({ error })
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {}
    }
    const timer = setTimeout(() => kill('timeout'), limits.timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limits.maxOutput) kill('too_large')
      else chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const joined = Buffer.concat([stderr, chunk])
      stderr = joined.subarray(Math.max(0, joined.length - STDERR_TAIL * 2))
    })
    child.on('error', () => settle({ error: 'spawn' }))
    child.on('close', (code) => settle(code === 0 ? { stdout: Buffer.concat(chunks).toString('utf8') } : { error: 'exit', code: code ?? 1, stderr: tail(stderr) }))
  })
}
