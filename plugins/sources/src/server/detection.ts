import type { Database } from '@gouda/server/db.ts'
import { badRequest } from '@gouda/server/http.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { DEFAULT_ISSUE_DETECTION, type IssueDetection } from '../contract.ts'

const PATTERN_MAX = 200
const FLAGS = ['branch', 'title', 'description'] as const

/** A project's detection from a request. A pattern that isn't a regular expression is refused. */
export function detectionOf(given: unknown): IssueDetection {
  const body = (given && typeof given === 'object' ? given : {}) as Record<string, unknown>
  const pattern = typeof body.pattern === 'string' ? body.pattern.trim() : ''
  if (pattern.length > PATTERN_MAX) throw badRequest('invalid_pattern', `Keep the pattern under ${PATTERN_MAX} characters.`)
  if (pattern) {
    try {
      new RegExp(pattern, 'gi')
    } catch (error) {
      throw badRequest('invalid_pattern', `That isn't a regular expression Gouda can use: ${messageOf(error)}`)
    }
  }
  const flag = (name: (typeof FLAGS)[number]) => (typeof body[name] === 'boolean' ? body[name] : DEFAULT_ISSUE_DETECTION[name])
  return { pattern: pattern || null, branch: flag('branch'), title: flag('title'), description: flag('description') }
}

/** What `pattern` finds in `text`: each match's first group when it has one, else the whole match. */
export const matchesIn = (pattern: string, text: string): string[] =>
  [...text.matchAll(new RegExp(pattern, 'gi'))].flatMap((match) => {
    const found = (match[1] ?? match[0]).trim()
    return found ? [found] : []
  })

export class DetectionStore {
  readonly #db: Database

  constructor(db: Database) {
    this.#db = db
  }

  get(projectId: string): IssueDetection {
    const row = this.#db.get<{ pattern: string | null; branch: number; title: number; description: number }>('SELECT * FROM issue_detection WHERE project_id = ?', projectId)
    return row ? { pattern: row.pattern, branch: row.branch === 1, title: row.title === 1, description: row.description === 1 } : DEFAULT_ISSUE_DETECTION
  }

  write(projectId: string, detection: IssueDetection): void {
    this.#db.run(
      `INSERT INTO issue_detection (project_id, pattern, branch, title, description) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET pattern = excluded.pattern, branch = excluded.branch, title = excluded.title, description = excluded.description`,
      projectId, detection.pattern, detection.branch ? 1 : 0, detection.title ? 1 : 0, detection.description ? 1 : 0,
    )
  }

  forgetProject(projectId: string): void {
    this.#db.run('DELETE FROM issue_detection WHERE project_id = ?', projectId)
  }
}
