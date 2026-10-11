import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { isSensitivePath } from '../src/sensitive-paths.ts'

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'gouda-sensitive-')))
const home = join(scratch, 'home')
const dataDir = join(scratch, 'data')
const repo = join(scratch, 'code', 'app')
mkdirSync(home)
mkdirSync(dataDir)
mkdirSync(repo, { recursive: true })

const denied = (path: string, roots: string[] = []) => isSensitivePath(path, { home, dataDir, roots })
const inHome = (path: string) => join(home, path)

test.each([
  '.ssh/id_ed25519',
  '.ssh',
  '.gnupg/private-keys-v1.d/a.key',
  '.aws/credentials',
  '.azure/accessTokens.json',
  '.config/gcloud/credentials.db',
  '.kube/config',
  '.config/gh/hosts.yml',
  '.config/op/config',
  '.password-store/github.gpg',
  '.config/hub',
  '.docker/config.json',
  '.netrc',
  '.git-credentials',
  '.config/git/credentials',
  '.npmrc',
  '.yarnrc.yml',
  '.pypirc',
  '.gem/credentials',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.terraform.d/credentials.tfrc.json',
  '.vault-token',
  '.pgpass',
  '.my.cnf',
  '.claude/.credentials.json',
  '.zsh_history',
  '.bash_history',
  'Library/Keychains/login.keychain-db',
  'Library/Cookies/Cookies.binarycookies',
  'Library/Safari/History.db',
  'Library/Containers/com.apple.Safari/Data/x',
  'Library/Mail/V10/x.emlx',
  'Library/Messages/chat.db',
  'Library/Application Support/Google/Chrome/Default/Login Data',
  'Library/Application Support/BraveSoftware/Brave-Browser/Default/Cookies',
  'Library/Application Support/Microsoft Edge/Default/Cookies',
  'Library/Application Support/Arc/User Data/Default/Cookies',
  'Library/Application Support/Firefox/Profiles/a/logins.json',
  'Library/Application Support/Vivaldi/Default/Cookies',
])('~/%s is always denied, even inside a worktree', (path) => {
  expect(denied(inHome(path))).toBe(true)
  expect(denied(inHome(path), [home])).toBe(true)
})

test('the system keychains are denied', () => {
  expect(denied('/Library/Keychains/System.keychain')).toBe(true)
})

test('Gouda’s data folder is denied wherever it is', () => {
  expect(denied(join(dataDir, 'data.key'))).toBe(true)
  expect(denied(dataDir)).toBe(true)
  const custom = join(scratch, 'elsewhere')
  mkdirSync(custom)
  expect(isSensitivePath(join(custom, 'gouda.sqlite'), { home, dataDir: custom, roots: [] })).toBe(true)
  expect(denied(join(custom, 'gouda.sqlite'))).toBe(false)
})

test.skipIf(process.platform !== 'darwin')('case doesn’t matter on macOS', () => {
  expect(denied(inHome('.SSH/id_rsa'))).toBe(true)
  expect(denied(inHome('.Aws/Credentials'))).toBe(true)
  expect(denied(inHome('library/keychains/login.keychain-db'))).toBe(true)
  expect(denied(join(repo, '.ENV.Local'))).toBe(true)
  expect(denied(join(repo, '.ENV.EXAMPLE'))).toBe(false)
  expect(denied(join(repo, 'ID_RSA'))).toBe(true)
  expect(denied(join(repo, 'ID_RSA'), [join(scratch, 'Code', 'App')])).toBe(false)
})

test.each([
  '.sshx/notes.txt',
  '.ssh-notes',
  '.awsome/config',
  '.config/ghost/x',
  '.npmrc.bak/x',
  'Library/Keychainsx/a',
  'Library/Application Support/Google/Chromebook/a',
  'notes/.ssh-like',
])('look-alike ~/%s is allowed', (path) => {
  expect(denied(inHome(path))).toBe(false)
})

test('a credential folder name away from home is fine', () => {
  expect(denied(join(repo, '.aws', 'credentials'))).toBe(false)
  expect(denied(join(repo, 'Library', 'Keychains', 'a'))).toBe(false)
})

test.each(['.ssh/config', '.ssh/id_rsa', '.gnupg/pubring.kbx', 'nested/.ssh'])('%s is denied anywhere, as in a dotfiles repo, even inside a worktree', (path) => {
  expect(denied(join(repo, path))).toBe(true)
  expect(denied(join(repo, path), [repo])).toBe(true)
})

test('a credential location under home that links elsewhere, as stow sets up, is denied where it really is', () => {
  const stowHome = join(scratch, 'stow-home')
  const dotfiles = join(scratch, 'dotfiles')
  mkdirSync(stowHome)
  mkdirSync(join(dotfiles, 'aws'), { recursive: true })
  mkdirSync(join(dotfiles, 'git'))
  writeFileSync(join(dotfiles, 'git', 'credentials'), '')
  symlinkSync(join(dotfiles, 'aws'), join(stowHome, '.aws'))
  symlinkSync(join(dotfiles, 'git', 'credentials'), join(stowHome, '.git-credentials'))
  const options = { home: stowHome, dataDir, roots: [dotfiles] }
  expect(isSensitivePath(join(dotfiles, 'aws', 'credentials'), options)).toBe(true)
  expect(isSensitivePath(join(dotfiles, 'git', 'credentials'), options)).toBe(true)
  expect(isSensitivePath(join(dotfiles, 'git', 'config'), options)).toBe(false)
})

test.each([
  ['.env', true],
  ['.env.local', true],
  ['.env.production', true],
  ['.env.example', false],
  ['.env.sample', false],
  ['.env.template', false],
  ['.env.dist', false],
  ['.env.local.example', false],
  ['.envrc', false],
  ['env', false],
  ['id_rsa', true],
  ['id_rsa.pub', true],
  ['id_ed25519', true],
  ['id_ecdsa_sk', true],
  ['server.pem', true],
  ['server.key', true],
  ['cert.p12', true],
  ['cert.pfx', true],
  ['vault.kdbx', true],
  ['keys.txt', false],
  ['pem', false],
  ['monkey', false],
])('%s outside any worktree is denied: %s; inside one it isn’t', (name, outside) => {
  expect(denied(join(repo, name))).toBe(outside)
  expect(denied(join(repo, 'nested', name), [repo])).toBe(false)
  expect(denied(join(repo, name), [join(scratch, 'code', 'ap')])).toBe(outside)
})

test('a symlinked home and data folder are matched by where they really are', () => {
  const linkedHome = join(scratch, 'home-link')
  const linkedData = join(scratch, 'data-link')
  symlinkSync(home, linkedHome)
  symlinkSync(dataDir, linkedData)
  const options = { home: linkedHome, dataDir: linkedData, roots: [] }
  expect(isSensitivePath(inHome('.ssh/id_rsa'), options)).toBe(true)
  expect(isSensitivePath(join(dataDir, 'data.key'), options)).toBe(true)
  expect(isSensitivePath(inHome('notes.md'), options)).toBe(false)
})

test('a symlinked worktree root still counts as inside', () => {
  const linkedRepo = join(scratch, 'repo-link')
  symlinkSync(repo, linkedRepo)
  expect(denied(join(repo, '.env'), [linkedRepo])).toBe(false)
})
