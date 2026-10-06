import { describe, expect, it } from 'vitest';
import type { CommandContext } from './context.ts';
import { ENV_PREFIX } from './context.ts';
import { commandEnv, substituteCommand } from './template.ts';

const ctx: CommandContext = {
  branch: 'feat/my-branch',
  path: '/Users/aaron/worktrees/my-branch',
  repo_path: '/Users/aaron/Projects/repo',
  color: '#2b59c3',
  pr_number: '42',
  pr_url: 'https://github.com/owner/repo/pull/42',
  repo: 'owner/repo',
  base: 'main',
};

const blankCtx: CommandContext = {
  branch: 'blank-workspace',
  path: '/Users/aaron/worktrees/blank-workspace',
  repo_path: '/Users/aaron/Projects/repo',
  color: '#3a7d44',
  pr_number: '',
  pr_url: '',
  repo: '',
  base: '',
};

describe('substituteCommand', () => {
  it('substitutes {branch}', () => {
    expect(substituteCommand('checkout {branch}', ctx)).toBe('checkout feat/my-branch');
  });

  it('substitutes {path}', () => {
    expect(substituteCommand('cd {path}', ctx)).toBe('cd /Users/aaron/worktrees/my-branch');
  });

  it('substitutes {color}', () => {
    expect(substituteCommand('echo {color}', ctx)).toBe('echo #2b59c3');
  });

  it('substitutes {pr_number}', () => {
    expect(substituteCommand('gh pr view {pr_number}', ctx)).toBe('gh pr view 42');
  });

  it('substitutes {pr_url}', () => {
    expect(substituteCommand('open {pr_url}', ctx)).toBe(
      'open https://github.com/owner/repo/pull/42',
    );
  });

  it('substitutes {repo}', () => {
    expect(substituteCommand('gh repo view {repo}', ctx)).toBe('gh repo view owner/repo');
  });

  it('substitutes {base}', () => {
    expect(substituteCommand('wt switch --create {branch} --base {base}', ctx)).toBe(
      'wt switch --create feat/my-branch --base main',
    );
  });

  it('substitutes {repo_path}', () => {
    expect(substituteCommand('git -C {repo_path} worktree remove {path}', ctx)).toBe(
      'git -C /Users/aaron/Projects/repo worktree remove /Users/aaron/worktrees/my-branch',
    );
  });

  it('substitutes every token in a single template that uses all of them', () => {
    const template = '{branch} {path} {repo_path} {color} {pr_number} {pr_url} {repo} {base}';
    expect(substituteCommand(template, ctx)).toBe(
      'feat/my-branch /Users/aaron/worktrees/my-branch /Users/aaron/Projects/repo #2b59c3 42 https://github.com/owner/repo/pull/42 owner/repo main',
    );
  });

  it('replaces ALL occurrences of a token that appears multiple times', () => {
    const template = '{branch}-{branch}-{branch}';
    expect(substituteCommand(template, ctx)).toBe('feat/my-branch-feat/my-branch-feat/my-branch');
  });

  it('substitutes repeated distinct tokens throughout a longer template', () => {
    const template = 'echo {color} && echo {color} && cd {path} && echo {path}';
    expect(substituteCommand(template, ctx)).toBe(
      'echo #2b59c3 && echo #2b59c3 && cd /Users/aaron/worktrees/my-branch && echo /Users/aaron/worktrees/my-branch',
    );
  });

  it('substitutes empty-string values without erroring, for a blank workspace', () => {
    const template = 'gh pr view {pr_number} {pr_url} {repo}';
    expect(substituteCommand(template, blankCtx)).toBe('gh pr view   ');
  });

  it('does not add quoting or escaping around values containing spaces', () => {
    const spacedCtx: CommandContext = { ...ctx, branch: 'feat/has spaces here' };
    expect(substituteCommand('checkout {branch}', spacedCtx)).toBe(
      'checkout feat/has spaces here',
    );
  });

  it('leaves unknown tokens untouched', () => {
    expect(substituteCommand('do {foo} then {branch}', ctx)).toBe(
      'do {foo} then feat/my-branch',
    );
  });

  it('leaves a template with no tokens untouched', () => {
    expect(substituteCommand('echo hello world', ctx)).toBe('echo hello world');
  });
});

describe('commandEnv', () => {
  it('builds the full GOUDA_* environment map with all keys', () => {
    expect(commandEnv(ctx)).toEqual({
      [`${ENV_PREFIX}BRANCH`]: 'feat/my-branch',
      [`${ENV_PREFIX}PATH`]: '/Users/aaron/worktrees/my-branch',
      [`${ENV_PREFIX}REPO_PATH`]: '/Users/aaron/Projects/repo',
      [`${ENV_PREFIX}COLOR`]: '#2b59c3',
      [`${ENV_PREFIX}PR_NUMBER`]: '42',
      [`${ENV_PREFIX}PR_URL`]: 'https://github.com/owner/repo/pull/42',
      [`${ENV_PREFIX}REPO`]: 'owner/repo',
      [`${ENV_PREFIX}BASE`]: 'main',
    });
  });

  it('uses ENV_PREFIX + UPPERCASE key naming, e.g. GOUDA_PR_NUMBER', () => {
    expect(commandEnv(ctx)).toHaveProperty('GOUDA_PR_NUMBER', '42');
    expect(commandEnv(ctx).GOUDA_PR_NUMBER).toBe(`${ctx.pr_number}`);
  });

  it('includes empty-string values for a blank workspace rather than omitting them', () => {
    const env = commandEnv(blankCtx);
    expect(env).toHaveProperty(`${ENV_PREFIX}PR_NUMBER`, '');
    expect(env).toHaveProperty(`${ENV_PREFIX}PR_URL`, '');
    expect(env).toHaveProperty(`${ENV_PREFIX}REPO`, '');
    expect(env).toHaveProperty(`${ENV_PREFIX}BASE`, '');
    expect(Object.keys(env)).toHaveLength(8);
  });
});
