import type { CommandContext } from './context.ts';
import { ENV_PREFIX } from './context.ts';

/** The CommandContext keys, in the order tokens are documented. */
const TOKEN_KEYS = [
  'branch',
  'path',
  'repo_path',
  'color',
  'pr_number',
  'pr_url',
  'repo',
  'base',
] as const;

/**
 * Replace every {branch} {path} {repo_path} {color} {pr_number} {pr_url} {repo}
 * {base} token in the template with the corresponding CommandContext value. All
 * occurrences replaced.
 *
 * Substitution is literal: values are inserted verbatim with no shell quoting or
 * escaping (that's the user's responsibility, matching pr-sync behaviour). Tokens
 * not among the known keys (e.g. {foo}) are left untouched.
 */
export function substituteCommand(template: string, ctx: CommandContext): string {
  let result = template;
  for (const key of TOKEN_KEYS) {
    result = result.split(`{${key}}`).join(ctx[key]);
  }
  return result;
}

/**
 * Build the environment map exported alongside the command: GOUDA_BRANCH, GOUDA_PATH,
 * GOUDA_COLOR, GOUDA_PR_NUMBER, GOUDA_PR_URL, GOUDA_REPO, GOUDA_BASE (ENV_PREFIX +
 * UPPERCASE key).
 */
export function commandEnv(ctx: CommandContext): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of TOKEN_KEYS) {
    env[`${ENV_PREFIX}${key.toUpperCase()}`] = ctx[key];
  }
  return env;
}
