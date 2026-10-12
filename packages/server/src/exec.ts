import { execFile, spawn } from 'node:child_process'
import type { ProcessRegistry } from './processes.ts'

export type ExecResult<Output = string> = {
  stdout: Output
  stderr: string
  code: number
  /** The command ran past `timeoutMs` and was stopped. */
  timedOut: boolean
}

export type ExecOptions = {
  cwd: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  /** Written to the command's stdin, which is then closed. */
  input?: string | Buffer
  /** Keeps stdout as bytes, for output that may not be UTF-8. */
  raw?: boolean
}

export function exec(file: string, args: string[], options: ExecOptions & { raw: true }): Promise<ExecResult<Buffer>>
export function exec(file: string, args: string[], options: ExecOptions & { raw?: false }): Promise<ExecResult>
export function exec(file: string, args: string[], options: ExecOptions): Promise<ExecResult<string | Buffer>> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { cwd: options.cwd, env: options.env, timeout: options.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
        const timedOut = error?.killed === true && typeof (error as { code?: unknown }).code !== 'string'
        const err = stderr.toString()
        resolve({ stdout: options.raw ? stdout : stdout.toString(), stderr: err || (error && !err ? error.message : ''), code, timedOut })
      },
    )
    if (options.input != null) {
      // A command that exits without reading all of it closes the pipe, which isn't the caller's failure.
      child.stdin?.on('error', () => {})
      child.stdin?.end(options.input)
    }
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
  /** Tracks the command's process group while it runs, so the service stops it when it closes. */
  processes?: ProcessRegistry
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
    const release = options.processes?.add(child.pid) ?? (() => {})
    let output = ''
    const kept = { stdout: [] as Buffer[], stderr: [] as Buffer[] }
    const sizes = { stdout: 0, stderr: 0 }
    const cut = { stdout: false, stderr: false }
    let timedOut = false
    let aborted = false
    const capture = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const room = max - sizes[stream]
      if (chunk.length > room) cut[stream] = true
      if (room <= 0) return
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk
      kept[stream].push(piece)
      sizes[stream] += piece.length
    }
    const emit = (text: string, callback?: (chunk: string) => void) => {
      if (!text) return
      output += text
      options.onOutput?.(text)
      callback?.(text)
    }
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() }
    const listen = (stream: 'stdout' | 'stderr', callback?: (chunk: string) => void) => {
      child[stream].on('data', (chunk: Buffer) => {
        capture(stream, chunk)
        emit(decoders[stream].decode(chunk, { stream: true }), callback)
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
      release()
      if (timer) clearTimeout(timer)
      if (escalation) clearTimeout(escalation)
      options.signal?.removeEventListener('abort', onAbort)
      emit(decoders.stdout.decode(), options.onStdout)
      emit(decoders.stderr.decode(), options.onStderr)
      // A streaming decode holds back a character the cap cut in half, rather than writing a replacement for it.
      const text = (stream: 'stdout' | 'stderr') => {
        const bytes = Buffer.concat(kept[stream])
        return cut[stream] ? new TextDecoder().decode(bytes, { stream: true }) : bytes.toString()
      }
      resolve({ code, output: output + extra, stdout: text('stdout'), stderr: text('stderr') + extra, truncated: cut.stdout || cut.stderr, timedOut, aborted })
    }
    child.on('error', (error) => finish(127, error.message))
    child.on('close', (code) => finish(code ?? 1))
  })
}
