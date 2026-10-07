import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

// Variables that must never reach a process the service starts: agents, terminals, or helper CLIs.
const SECRET_ENV = /^(GOUDA_DATA_KEY|GOUDA_TOKEN|GITHUB_TOKEN|GH_TOKEN)$/

/** `env` without the service's secrets, ready to hand to a child process. */
export function scrubbedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !SECRET_ENV.test(key)))
}

/** Where `command` resolves on `env`'s PATH, or the path itself when it has a slash. Null when it isn't there. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv): string | null {
  if (command.includes('/')) return existsSync(command) ? command : null
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, command)
    if (existsSync(candidate)) return candidate
  }
  return null
}
