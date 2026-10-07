import type { Worktree } from '@gouda/protocol/domain.ts'
import { pastedContent, truncateBytes, type ContextSection } from '@gouda/plugin-agents/server/context.ts'

const BODY_BYTES = 600
const MAX_FILES = 30

/** What the section knows of a worktree's pull request. Body and files are missing until the mirror has them. */
export type ContextPull = { number: number; title: string; state: string; branch: string; body: string | null; files: string[] }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** GitHub's rendered body as plain text: block ends become line breaks, tags go, and entities are decoded. */
export function plainText(html: string): string {
  return html
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|pre|blockquote|tr)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? entity
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const changedFiles = (files: string[]) => {
  const more = files.length - MAX_FILES
  return `Changed files (${files.length}): ${files.slice(0, MAX_FILES).join(', ')}${more > 0 ? `, +${more} more` : ''}`
}

/** The worktree's pull request, read from the mirror only, so a worktree without one has no items. */
export function pullRequestSection(pullFor: (worktree: Worktree) => ContextPull | null): ContextSection {
  return {
    id: 'pr',
    label: 'Pull request',
    order: 10,
    defaultIncluded: false,
    budget: { maxItems: 1, maxBytesPerItem: 2000, overflow: 'truncate-tail' },
    items: (worktree) => {
      const pull = pullFor(worktree)
      if (!pull) return []
      const body = pull.body ? plainText(pull.body) : ''
      return [{
        id: `pr:${pull.number}`,
        kind: 'PR',
        label: `#${pull.number} ${pull.title}`,
        ...(body ? { body: truncateBytes(body, BODY_BYTES) } : {}),
        details: [`State: ${pull.state}`, `Branch: ${pull.branch}`, ...(pull.files.length ? [changedFiles(pull.files)] : [])],
      }]
    },
    // The body is the author's, not the user's, so it goes to Claude as pasted content.
    format: ([item]) => {
      if (!item) return ''
      return [`## Pull request ${item.label}`, ...(item.details ?? []), ...(item.body ? [pastedContent(item.body)] : [])].join('\n')
    },
  }
}
