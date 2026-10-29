// Builds Gouda from a checkout of its own and installs the app, so the Gouda you use only changes when you run this.
// The built app runs its service from that checkout, so merging into the repo you work in leaves it alone.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const USAGE = `Usage: pnpm app:update [checkout] [--ref <ref>] [--install-dir <dir>]

  checkout       The checkout Gouda is built and its service run from. Cloned from this repo the first time.
                 Defaults to a sibling of this repo named <repo>.build.
  --ref          The branch, tag or commit to build, fetched from the checkout's origin. Defaults to main.
  --install-dir  Where Gouda.app goes. Defaults to ~/Applications.`

function fail(message: string): never {
  console.error(`app:update: ${message}`)
  process.exit(1)
}

function run(command: string, args: string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (result.status !== 0) fail(`${command} ${args.join(' ')} failed in ${cwd}.`)
}

function read(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) fail(`${command} ${args.join(' ')} failed in ${cwd}: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

const expandHome = (path: string) => (path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path)

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { ref: { type: 'string', default: 'main' }, 'install-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
})
if (values.help) {
  console.log(USAGE)
  process.exit(0)
}
if (positionals.length > 1) fail(`give one checkout at most.\n\n${USAGE}`)
if (process.platform !== 'darwin') fail('Gouda builds for macOS only.')

// The repo's main checkout, even when this runs from one of its worktrees, which come and go.
const source = dirname(read('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], import.meta.dirname))
const checkout = resolve(expandHome(positionals[0] ?? `${source}.build`))
const installDir = resolve(expandHome(values['install-dir'] ?? '~/Applications'))
if (checkout === source) fail('the checkout has to be its own, not the repo you work in.')

if (!existsSync(checkout)) {
  console.log(`Cloning ${source} into ${checkout}`)
  mkdirSync(dirname(checkout), { recursive: true })
  run('git', ['clone', '--quiet', source, checkout], dirname(checkout))
} else {
  read('git', ['rev-parse', '--git-dir'], checkout)
  if (read('git', ['status', '--porcelain', '--untracked-files=no'], checkout)) fail(`${checkout} has changes of its own. It's only for building Gouda, so put them back first.`)
}

console.log(`Building ${values.ref} from ${read('git', ['remote', 'get-url', 'origin'], checkout)}`)
run('git', ['fetch', '--quiet', 'origin', values.ref], checkout)
run('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], checkout)
const commit = read('git', ['log', '-1', '--format=%h %s'], checkout)

run('pnpm', ['install', '--frozen-lockfile'], checkout)
run('pnpm', ['--filter', '@gouda/desktop', 'build'], checkout)
run('pnpm', ['--filter', '@gouda/extension', 'build'], checkout)

const built = join(checkout, 'apps/desktop/src-tauri/target/release/bundle/macos/Gouda.app')
if (!existsSync(built)) fail(`the build finished, but ${built} isn't there.`)
const installed = join(installDir, 'Gouda.app')
mkdirSync(installDir, { recursive: true })
rmSync(installed, { recursive: true, force: true })
run('ditto', [built, installed], installDir)

console.log(`
Gouda is in ${installed}, built from ${commit}.
Its service runs from ${checkout}, so leave that checkout where it is.
Quit Gouda and open it again to run this build.

The GitHub extension is in ${join(checkout, 'apps/extension/dist')}. Load it unpacked in chrome://extensions
(brave://extensions in Brave) the first time, and reload it there after each update.`)
