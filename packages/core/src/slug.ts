export function slugify(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'project'
}

/** `git@github.com:owner/repo.git`, `git@github.com:/owner/repo.git` or `https://github.com/owner/repo(.git)` → `owner/repo`. */
export function githubRepoFromRemote(url: string): string | null {
  const match = url.trim().match(/github\.com(?::\/?|\/)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/)
  return match ? `${match[1]}/${match[2]}` : null
}
