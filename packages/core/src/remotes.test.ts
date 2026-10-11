import { expect, test } from 'vitest'
import { isAllowedRemoteUrl, isSafeRemoteName, maskCredentials } from './remotes.ts'

test('remote URLs are limited to https, ssh, git, scp-style and absolute paths', () => {
  for (const url of ['https://github.com/acme/widgets.git', 'ssh://git@github.com/acme/widgets.git', 'git://example.com/repo.git', 'git@github.com:acme/widgets.git', '/tmp/origin.git']) {
    expect(isAllowedRemoteUrl(url), url).toBe(true)
  }
  for (const url of ['ext::sh -c touch% /tmp/pwned', 'fd::17', '-uhelp', '--upload-pack=touch /tmp/x', 'http://example.com/repo.git', 'file:///tmp/origin.git', 'relative/path', 'github.com:acme/widgets', 'https://example.com/a b', 'https://example.com/\nx', '']) {
    expect(isAllowedRemoteUrl(url), url).toBe(false)
  }
})

test('remote names follow the safe-ref rules', () => {
  for (const name of ['origin', 'upstream', 'my-fork', 'jane_doe', 'fork.2']) expect(isSafeRemoteName(name), name).toBe(true)
  for (const name of ['', '-x', '.hidden', 'a..b', 'a/b', 'fork.lock', 'a b', 'a;b', '$(x)', 'x'.repeat(101)]) expect(isSafeRemoteName(name), name).toBe(false)
})

test('credentials in a remote URL are masked, but an ssh user is kept', () => {
  expect(maskCredentials('https://x-access-token:ghp_secret@github.com/acme/widgets.git')).toBe('https://***@github.com/acme/widgets.git')
  expect(maskCredentials('https://ghp_secret@github.com/acme/widgets.git')).toBe('https://***@github.com/acme/widgets.git')
  expect(maskCredentials('ssh://git@github.com/acme/widgets.git')).toBe('ssh://git@github.com/acme/widgets.git')
  expect(maskCredentials('ssh://git:hunter2@example.com/repo.git')).toBe('ssh://git:***@example.com/repo.git')
  expect(maskCredentials('git@github.com:acme/widgets.git')).toBe('git@github.com:acme/widgets.git')
  expect(maskCredentials('/tmp/origin.git')).toBe('/tmp/origin.git')
})
