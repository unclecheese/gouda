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

/** Runs a user-supplied command line through the login shell, streaming output to `onOutput`. */
export function runShell(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; onOutput?(chunk: string): void; timeoutMs?: number },
): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const shell = options.env.SHELL || '/bin/zsh'
    const child = spawn(shell, ['-lc', command], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const onData = (chunk: Buffer) => {
      const text = chunk.toString()
      output += text
      options.onOutput?.(text)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    const timer = options.timeoutMs ? setTimeout(() => child.kill('SIGTERM'), options.timeoutMs) : null
    child.on('error', (error) => {
      if (timer) clearTimeout(timer)
      resolve({ code: 127, output: output + error.message })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: code ?? 1, output })
    })
  })
}
