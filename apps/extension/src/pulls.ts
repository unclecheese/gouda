/** A pull request on GitHub. */
export type Pull = { owner: string; repo: string; number: number }

const PATH = /^\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:\/|$)/

/** The pull request a github.com path is on, from its conversation to its files. */
export function pullAt(path: string): Pull | null {
  const match = PATH.exec(path)
  return match ? { owner: match[1]!, repo: match[2]!, number: Number(match[3]) } : null
}

/** The pull request a link goes to, when it's one on github.com. */
export function pullOfHref(href: string): Pull | null {
  let url: URL
  try {
    url = new URL(href, 'https://github.com')
  } catch {
    return null
  }
  return url.origin === 'https://github.com' ? pullAt(url.pathname) : null
}

/** The link Gouda opens the pull request's worktree from. */
export const goudaUrl = (pull: Pull): string => `gouda://pull/${pull.owner}/${pull.repo}/${pull.number}`
