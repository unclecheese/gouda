import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

const BASE_ENV = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'XDG_CONFIG_HOME', 'KUBECONFIG', 'GOOGLE_APPLICATION_CREDENTIALS'])
const PREFIXES = ['DOCKER_', 'COMPOSE_', 'AWS_']
const PROXY = /^(https?_proxy|no_proxy)$/i

/**
 * The environment the docker CLI sees. DOCKER_HOST and DOCKER_CONTEXT are how OrbStack, colima and
 * Docker Desktop differ; the proxy and cloud variables let pulls and credential helpers work.
 */
export function dockerEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value != null && (BASE_ENV.has(key) || PROXY.test(key) || PREFIXES.some((p) => key.startsWith(p)))) out[key] = value
  }
  return out
}

export type DockerCliFailure = 'not_installed' | 'daemon_down' | 'failed'

export class DockerCliError extends Error {
  readonly kind: DockerCliFailure
  readonly stderr: string

  constructor(kind: DockerCliFailure, message: string, stderr = '') {
    super(message)
    this.kind = kind
    this.stderr = stderr
  }
}

const DAEMON_DOWN = /cannot connect to the docker daemon|docker daemon is not running|error during connect/i

/** Runs the docker CLI without a shell. The binary is looked up on the login shell's PATH at each call, so installing Docker needs no restart. */
export class DockerCli {
  readonly #binary: string | undefined
  readonly #env: Record<string, string>

  constructor(options: { binary?: string; env: NodeJS.ProcessEnv }) {
    this.#binary = options.binary
    this.#env = dockerEnv(options.env)
  }

  get env(): Record<string, string> {
    return this.#env
  }

  file(): string | null {
    if (this.#binary) return existsSync(this.#binary) ? this.#binary : null
    for (const dir of (this.#env.PATH ?? '').split(delimiter)) {
      if (dir && existsSync(join(dir, 'docker'))) return join(dir, 'docker')
    }
    return null
  }

  #require(): string {
    const file = this.file()
    if (!file) throw new DockerCliError('not_installed', 'The docker command was not found on your PATH.')
    return file
  }

  run(args: string[], options: { timeout?: number } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      let file: string
      try {
        file = this.#require()
      } catch (error) {
        return reject(error)
      }
      execFile(file, args, { env: this.#env, timeout: options.timeout ?? 20_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout))
        const e = error as NodeJS.ErrnoException & { killed?: boolean }
        if (e.code === 'ENOENT') return reject(new DockerCliError('not_installed', 'The docker command was not found on your PATH.'))
        const text = String(stderr).trim()
        if (DAEMON_DOWN.test(text)) return reject(new DockerCliError('daemon_down', 'The Docker daemon is not reachable.', text))
        const tail = text.split('\n').slice(-4).join('\n')
        reject(new DockerCliError('failed', tail || (e.killed ? `docker ${args[0]} timed out` : e.message), text))
      })
    })
  }

  spawn(args: string[]): ChildProcessWithoutNullStreams {
    return spawn(this.#require(), args, { env: this.#env })
  }
}
