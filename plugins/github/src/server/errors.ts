import { HttpError } from '@gouda/server/http.ts'

/**
 * A failed GitHub response as the error the client turns into a sentence. Rate limits come as 403 or
 * 429 with an exhausted quota or a retry-after; SAML enforcement as 403 with x-github-sso. The
 * message is the code itself, so the client knows there's no prose of GitHub's to keep.
 */
export function ghError(res: Response): HttpError | null {
  if (res.ok) return null
  if (res.status === 401) return failure(401, 'reauth')
  if ((res.status === 403 || res.status === 429) && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after'))) return failure(429, 'rate_limited')
  if (res.status === 403) return res.headers.has('x-github-sso') ? failure(403, 'sso') : failure(403, 'forbidden')
  return failure(502, 'github_unavailable')
}

export const failure = (status: 401 | 403 | 404 | 409 | 422 | 429 | 502, code: string, details?: Record<string, unknown>) => new HttpError(status, code, code, details)

export const notLoaded = (code: 'node_id_unknown' | 'head_sha_unknown') => failure(409, code)

export const noGitHubRepo = () => new HttpError(409, 'no_github_repo', "The remote this project's pull requests go to isn't on GitHub.")
