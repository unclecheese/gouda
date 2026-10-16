import { expect, test } from 'vitest'
import { githubRepoFromRemote, slugify } from './slug.ts'

test('slugify', () => {
  expect(slugify('Client A')).toBe('client-a')
  expect(slugify('  ***  ')).toBe('project')
})

test('parses GitHub remotes', () => {
  expect(githubRepoFromRemote('git@github.com:unclecheese/gouda.git')).toBe('unclecheese/gouda')
  expect(githubRepoFromRemote('git@github.com:/Runn-Fast/runn-cli.git')).toBe('Runn-Fast/runn-cli')
  expect(githubRepoFromRemote('https://github.com/unclecheese/gouda')).toBe('unclecheese/gouda')
  expect(githubRepoFromRemote('https://github.com/unclecheese/gouda.git')).toBe('unclecheese/gouda')
  expect(githubRepoFromRemote('ssh://git@github.com/owner/my.repo.git')).toBe('owner/my.repo')
  expect(githubRepoFromRemote('git@gitlab.com:owner/repo.git')).toBeNull()
})
