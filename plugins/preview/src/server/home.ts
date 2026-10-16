import type { Worktree } from '@gouda/protocol/domain.ts'
import { runShell } from '@gouda/server/exec.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import type { PreviewHome, PreviewSettings } from '../contract.ts'

export const COMMAND_TIMEOUT_MS = 15_000
const MAX_OUTPUT_BYTES = 64 * 1024
const STDERR_TAIL = 400

// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[A-Za-z]|\(B)/g
const URL_IN_TEXT = /https?:\/\/[^\s"'<>`]+/i

/** Whether a preview may open `url`: http or https with a host, and no credentials. */
export function previewableUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

/** The first http or https URL in a command's output, without the punctuation that ends a sentence round it. */
export function urlInOutput(output: string): string | null {
  const found = URL_IN_TEXT.exec(output.replace(ANSI, ''))?.[0].replace(/[).,;:!?\]}]+$/, '')
  return found && previewableUrl(found) ? found : null
}

export type HomeContext = { env: NodeJS.ProcessEnv; processes?: ProcessRegistry; timeoutMs?: number }

/** Where the worktree's preview opens, running the project's command in the worktree when it has one. */
export async function previewHome(settings: PreviewSettings, worktree: Worktree, context: HomeContext): Promise<PreviewHome> {
  if (settings.source === 'dev-server') return { source: 'dev-server', url: null, error: null }
  if (settings.source === 'url') return { source: 'url', url: settings.url, error: null }
  const timeoutMs = context.timeoutMs ?? COMMAND_TIMEOUT_MS
  const result = await runShell(settings.command, { cwd: worktree.path, env: context.env, processes: context.processes, timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES })
  const failed = (error: string): PreviewHome => ({ source: 'command', url: null, error })
  if (result.timedOut) return failed(`The command didn’t finish within ${Math.round(timeoutMs / 1000)}s.`)
  if (result.code !== 0) {
    const stderr = result.stderr.replace(ANSI, '').trim()
    return failed(`The command exited with code ${result.code}.${stderr ? ` ${stderr.length > STDERR_TAIL ? `…${stderr.slice(-STDERR_TAIL)}` : stderr}` : ''}`)
  }
  const url = urlInOutput(result.stdout)
  return url ? { source: 'command', url, error: null } : failed('The command printed no http or https URL.')
}
