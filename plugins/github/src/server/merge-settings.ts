import type { MergeMethod, MergeSettings } from '../contract.ts'
import { ownerAndName } from './client.ts'
import { failure } from './errors.ts'
import type { PullService } from './pulls.ts'

const SETTINGS_TTL_MS = 60 * 60_000
const ALLOWED = [['merge', 'mergeCommitAllowed'], ['squash', 'squashMergeAllowed'], ['rebase', 'rebaseMergeAllowed']] as const

type RepoSettings = Record<(typeof ALLOWED)[number][1] | 'autoMergeAllowed' | 'deleteBranchOnMerge', boolean> & {
  viewerDefaultMergeMethod: string | null
  defaultBranchRef: { name: string } | null
}

const SETTINGS_QUERY = `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) {
  mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed deleteBranchOnMerge viewerDefaultMergeMethod defaultBranchRef { name }
} }`

/** One repo's settings as held: when they were asked for, the answer coming, and the answer once it came. */
type HeldSettings = { at: number; settings: Promise<MergeSettings>; read?: MergeSettings }

/**
 * Each repo's merge settings, read with one GraphQL query and held for an hour. The default method is the viewer's
 * own, so they're held per account.
 */
export class MergeSettingsCache {
  readonly #pulls: PullService
  readonly #login: () => string | null
  readonly #now: () => number
  readonly #held = new Map<string, HeldSettings>()

  constructor(pulls: PullService, login: () => string | null, now: () => number) {
    this.#pulls = pulls
    this.#login = login
    this.#now = now
  }

  get(repo: string): Promise<MergeSettings> {
    const key = this.#key(repo)
    const held = this.#held.get(key)
    if (held && this.#now() - held.at < SETTINGS_TTL_MS) return held.settings
    const settings = this.#read(repo)
    const entry: HeldSettings = { at: this.#now(), settings }
    this.#held.set(key, entry)
    settings.then((read) => (entry.read = read), () => this.#held.delete(key))
    return settings
  }

  /** The repo's settings when they're held and still fresh, without asking GitHub. */
  held(repo: string): MergeSettings | null {
    const held = this.#held.get(this.#key(repo))
    return held?.read && this.#now() - held.at < SETTINGS_TTL_MS ? held.read : null
  }

  #key(repo: string): string {
    return `${this.#login() ?? ''}:${repo}`
  }

  async #read(repo: string): Promise<MergeSettings> {
    const data = await this.#pulls.client.graphql<{ repository: RepoSettings | null }>(await this.#pulls.token(), SETTINGS_QUERY, ownerAndName(repo))
    const found = data?.repository
    if (!found) throw failure(404, 'repo_not_found')
    const methods = ALLOWED.flatMap(([method, field]): MergeMethod[] => (found[field] ? [method] : []))
    const preferred = found.viewerDefaultMergeMethod?.toLowerCase() as MergeMethod | undefined
    return {
      methods,
      defaultMethod: preferred && methods.includes(preferred) ? preferred : methods[0] ?? 'merge',
      autoMergeAllowed: found.autoMergeAllowed,
      deleteBranchOnMerge: found.deleteBranchOnMerge,
      defaultBranch: found.defaultBranchRef?.name ?? null,
    }
  }
}
