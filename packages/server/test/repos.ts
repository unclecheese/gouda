import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()

/** A repo with one commit on `main`, optionally with a GitHub origin. */
export async function initRepo(options: { origin?: string; name?: string } = {}): Promise<string> {
  const parent = realpathSync(await mkdtemp(join(tmpdir(), 'gouda-repo-')))
  const dir = join(parent, options.name ?? 'repo')
  execFileSync('mkdir', ['-p', dir])
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  await writeFile(join(dir, 'README.md'), '# test\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'init')
  if (options.origin) git(dir, 'remote', 'add', 'origin', options.origin)
  return dir
}
