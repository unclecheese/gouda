import type { Worktree } from '@gouda/protocol/domain.ts'

/**
 * Text another plugin hands Claude when a session in a worktree starts or resumes, appended to its
 * system prompt. Null or empty adds nothing.
 */
export type ContextProvider = (worktree: Worktree) => string | null | Promise<string | null>
