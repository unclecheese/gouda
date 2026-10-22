import { expect, test } from 'vitest'
import { testMatcher, testPatternProblem } from './test-files.ts'

test('the defaults pick out tests by their names and folders, at any depth', () => {
  const isTest = testMatcher(null)
  for (const path of [
    'src/a.test.ts', 'b.spec.tsx', 'pkg/server_test.go', 'spec/models/user_spec.rb', 'app/tests/test_views.py', 'test/models/user_test.rb',
    'src/__tests__/a.ts', 'src/__mocks__/fs.ts', 'src/__snapshots__/a.test.ts.snap', 'packages/web/e2e/login.ts', 'pkg/testdata/in.json',
  ]) expect(isTest(path), path).toBe(true)
  for (const path of ['src/latest/a.ts', 'src/contest.ts', 'testing.md', 'src/attest/x.ts', 'specs.md', 'app/models/test_helper_thing.rb']) {
    expect(isTest(path), path).toBe(false)
  }
})

test('a project’s own globs and regular expressions replace the defaults', () => {
  const isTest = testMatcher(['src/**/*.check.ts', 'fixtures/', '/^qa\\//', '*.{snap,golden}', 'case[0-9].txt'])
  expect(isTest('src/a/b/c.check.ts')).toBe(true)
  expect(isTest('src/c.check.ts')).toBe(true)
  expect(isTest('lib/src/c.check.ts')).toBe(false)
  expect(isTest('app/fixtures/users.yml')).toBe(true)
  expect(isTest('qa/smoke.rb')).toBe(true)
  expect(isTest('docs/qa/smoke.rb')).toBe(false)
  expect(isTest('out/a.golden')).toBe(true)
  expect(isTest('case3.txt')).toBe(true)
  expect(isTest('src/a.test.ts')).toBe(false)
})

test('a pattern that can’t be read is named, and left out of matching', () => {
  expect(testPatternProblem('/(unclosed/')).toBe("/(unclosed/ isn't a pattern Gouda can read.")
  expect(testPatternProblem('*.test.*')).toBeNull()
  expect(testMatcher(['/(unclosed/', '*.test.*'])('a.test.ts')).toBe(true)
})
