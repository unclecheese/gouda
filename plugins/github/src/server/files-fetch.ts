import type { FilesCompleteness } from '../contract.ts'
import type { GitHubClient } from './client.ts'
import { failure } from './errors.ts'

export type GitHubFile = { filename: string; status: string; additions: number; deletions: number; sha: string | null; patch?: string }

export const FILES_PAGE_SIZE = 100
export const FILES_LIMIT = 3000

const isGitHubFile = (value: unknown): value is GitHubFile => {
  if (!value || typeof value !== 'object') return false
  const f = value as Partial<GitHubFile>
  return typeof f.filename === 'string' && !!f.filename && typeof f.status === 'string' && typeof f.additions === 'number' && typeof f.deletions === 'number'
}

/**
 * Every file GitHub will list for a pull, in its order: 100 a page until a short page, a full page
 * with no `next` link, or the 30th page. Past that GitHub lists nothing, so the pull's own
 * `changed_files` decides whether the list is complete. Nothing is written.
 */
export async function fetchFiles(client: GitHubClient, token: string, repo: string, number: number): Promise<{ files: GitHubFile[]; completeness: FilesCompleteness }> {
  const files: GitHubFile[] = []
  const complete = () => ({ files, completeness: { kind: 'complete' as const } })
  for (let page = 1; page <= FILES_LIMIT / FILES_PAGE_SIZE; page++) {
    const res = await client.restOk(token, `/repos/${repo}/pulls/${number}/files?per_page=${FILES_PAGE_SIZE}&page=${page}`)
    const body: unknown = await res.json().catch(() => null)
    if (!Array.isArray(body) || !body.every(isGitHubFile)) throw failure(502, 'github_unavailable')
    files.push(...body)
    if (body.length < FILES_PAGE_SIZE || !/rel="next"/.test(res.headers.get('link') ?? '')) return complete()
  }
  const pull = (await (await client.restOk(token, `/repos/${repo}/pulls/${number}`)).json()) as { changed_files?: unknown }
  const reportedTotal = typeof pull.changed_files === 'number' ? pull.changed_files : null
  if (reportedTotal !== null && reportedTotal <= files.length) return complete()
  return { files, completeness: { kind: 'incomplete', received: files.length, reportedTotal, limit: FILES_LIMIT } }
}
