import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git } from '@gouda/server/test/repos.ts'

export async function bareRepo(): Promise<string> {
  const dir = realpathSync(await mkdtemp(join(tmpdir(), 'gouda-origin-')))
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', dir])
  return dir
}

export async function commit(repo: string, file: string, text = `${file}\n`) {
  await writeFile(join(repo, file), text)
  git(repo, 'add', file)
  git(repo, 'commit', '-qm', `Add ${file}`)
}

/** A second clone of `origin`, for pushing commits this repo doesn't have. */
export async function otherClone(origin: string): Promise<string> {
  const other = join(await mkdtemp(join(tmpdir(), 'gouda-clone-')), 'clone')
  git(tmpdir(), 'clone', '-q', origin, other)
  git(other, 'config', 'user.email', 'other@example.com')
  git(other, 'config', 'user.name', 'Other')
  git(other, 'config', 'commit.gpgsign', 'false')
  return other
}

/** Pushes a commit adding `file` to origin's `main` from another clone. */
export async function pushTheirs(origin: string, file: string, text?: string) {
  const other = await otherClone(origin)
  await commit(other, file, text)
  git(other, 'push', '-q', 'origin', 'main')
}

/** A local HTTP remote that answers every request with `handle`, or never answers when it's left out. */
export async function httpRemote(handle?: Parameters<typeof createServer>[1]): Promise<{ server: Server; url: string }> {
  const server = createServer(handle ?? (() => {}))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return { server, url: `http://127.0.0.1:${port}/repo.git` }
}
