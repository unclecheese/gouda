import { execFile } from 'node:child_process'

const MARKER = '__GOUDA_ENV__'

/**
 * The environment a login shell would have. A GUI app launched from Finder gets a bare PATH, which
 * misses Homebrew, nvm and friends, so `claude`, `git` hooks and project commands wouldn't resolve.
 */
export function loginEnv(base: NodeJS.ProcessEnv, timeoutMs = 5000): Promise<NodeJS.ProcessEnv> {
  const shell = base.SHELL || '/bin/zsh'
  return new Promise((resolve) => {
    execFile(shell, ['-ilc', `printf '${MARKER}'; env -0`], { env: base, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      const at = stdout.indexOf(MARKER)
      if (error || at < 0) return resolve(base)
      const env: NodeJS.ProcessEnv = { ...base }
      for (const entry of stdout.slice(at + MARKER.length).split('\0')) {
        const eq = entry.indexOf('=')
        if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1)
      }
      resolve(env)
    })
  })
}
