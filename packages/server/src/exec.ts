import { execFile, spawn } from 'node:child_process'

export type ExecResult = { stdout: string; stderr: string; code: number }

export function exec(file: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(file, args, { cwd: options.cwd, env: options.env, timeout: options.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
      resolve({ stdout: String(stdout), stderr: String(stderr) || (error && !stderr ? error.message : ''), code })
    })
  })
}

export type ShellOptions = {
  cwd: string
  env: NodeJS.ProcessEnv
  /** Both streams as they arrive, interleaved. */
  onOutput?(chunk: string): void
  onStdout?(chunk: string): void
  onStderr?(chunk: string): void
  timeoutMs?: number
  /** Stops the command and everything it started. */
  signal?: AbortSignal
  /** How much of each stream is kept. The callbacks still see everything. */
  maxOutputBytes?: number
}

export type ShellResult = {
  code: number
  output: string
  stdout: string
  stderr: string
  /** At least one stream went past `maxOutputBytes`. */
  truncated: boolean
  timedOut: boolean
  aborted: boolean
}

export const MAX_SHELL_OUTPUT_BYTES = 1 << 20
const KILL_GRACE_MS = 5_000

/** Runs a user-supplied command line through the login shell, streaming output to the callbacks. */
export function runShell(command: string, options: ShellOptions): Promise<ShellResult> {
  const max = options.maxOutputBytes ?? MAX_SHELL_OUTPUT_BYTES
  if (options.signal?.aborted) {
    return Promise.resolve({ code: 130, output: '', stdout: '', stderr: '', truncated: false, timedOut: false, aborted: true })
  }
  return new Promise((resolve) => {
    const shell = options.env.SHELL || '/bin/zsh'
    // Its own process group, so stopping it reaches whatever the command started too.
    const child = spawn(shell, ['-lc', command], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let output = ''
    const kept = { stdout: [] as Buffer[], stderr: [] as Buffer[] }
    const sizes = { stdout: 0, stderr: 0 }
    let truncated = false
    let timedOut = false
    let aborted = false
    const capture = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const room = max - sizes[stream]
      if (chunk.length > room) truncated = true
      if (room <= 0) return
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk
      kept[stream].push(piece)
      sizes[stream] += piece.length
    }
    const listen = (stream: 'stdout' | 'stderr', callback?: (chunk: string) => void) => {
      const decoder = new TextDecoder()
      child[stream].on('data', (chunk: Buffer) => {
        capture(stream, chunk)
        const text = decoder.decode(chunk, { stream: true })
        output += text
        options.onOutput?.(text)
        callback?.(text)
      })
    }
    listen('stdout', options.onStdout)
    listen('stderr', options.onStderr)

    let escalation: ReturnType<typeof setTimeout> | null = null
    const stop = () => {
      const signal = (name: NodeJS.Signals) => {
        try {
          process.kill(-child.pid!, name)
        } catch {
          child.kill(name)
        }
      }
      signal('SIGTERM')
      escalation ??= setTimeout(() => signal('SIGKILL'), KILL_GRACE_MS)
    }
    const timer = options.timeoutMs ? setTimeout(() => { timedOut = true; stop() }, options.timeoutMs) : null
    const onAbort = () => {
      aborted = true
      stop()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (code: number, extra = '') => {
      if (timer) clearTimeout(timer)
      if (escalation) clearTimeout(escalation)
      options.signal?.removeEventListener('abort', onAbort)
      const text = (stream: 'stdout' | 'stderr') => Buffer.concat(kept[stream]).toString()
      resolve({ code, output: output + extra, stdout: text('stdout'), stderr: text('stderr') + extra, truncated, timedOut, aborted })
    }
    child.on('error', (error) => finish(127, error.message))
    child.on('close', (code) => finish(code ?? 1))
  })
}
