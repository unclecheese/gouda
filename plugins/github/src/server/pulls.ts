import type { EventBus } from '@gouda/server/events.ts'
import type { PrSynced, PullDetail } from '../contract.ts'
import type { AccountStore } from './account.ts'
import type { GitHubClient } from './client.ts'
import { failure } from './errors.ts'
import type { PrMirror } from './mirror.ts'
import { fetchPullComposite } from './pr-fetch.ts'

export const STALE_AFTER_MS = 45_000
const RATE_LIMIT_BACKOFF_MS = 60_000

export type PullDeps = { client: GitHubClient; accounts: AccountStore; mirror: PrMirror; events: EventBus; now: () => number }

export const detailResource = (repo: string, number: number) => `pr:${repo}#${number}`

/**
 * Pull request reads, served from the mirror and revalidated behind it. A cold read blocks on GitHub,
 * a stale one (older than 45s) answers from the mirror and refreshes in the background, and a forced
 * one blocks on a fresh fetch. A failed refresh leaves the old mirror in place.
 */
export class PullService {
  readonly #deps: PullDeps
  readonly #inFlight = new Map<string, Promise<void>>()
  #backoffUntil = 0

  constructor(deps: PullDeps) {
    this.#deps = deps
  }

  get client(): GitHubClient {
    return this.#deps.client
  }

  get mirror(): PrMirror {
    return this.#deps.mirror
  }

  async token(): Promise<string> {
    const token = await this.#deps.accounts.token()
    if (!token) throw failure(401, 'reauth')
    return token
  }

  async detail(repo: string, number: number, options: { force?: boolean } = {}): Promise<PullDetail> {
    const { mirror, now } = this.#deps
    const fetchedAt = mirror.fetchedAt(detailResource(repo, number))
    const held = fetchedAt != null ? mirror.read(repo, number) : null
    if (!held) {
      await this.refresh(repo, number)
      return mirror.read(repo, number)!
    }
    if (options.force) {
      await this.refresh(repo, number).catch(() => {})
    } else if (now() - fetchedAt! > STALE_AFTER_MS && now() >= this.#backoffUntil) {
      this.refresh(repo, number).catch(() => {})
    }
    return mirror.read(repo, number) ?? held
  }

  /** Fetches one pull from GitHub and swaps it into the mirror. Concurrent calls share one fetch. */
  refresh(repo: string, number: number): Promise<void> {
    const key = detailResource(repo, number)
    const running = this.#inFlight.get(key)
    if (running) return running
    const work = (async () => {
      try {
        const composite = await fetchPullComposite(this.#deps.client, await this.token(), repo, number)
        const { checksChanged } = this.#deps.mirror.write(repo, number, composite, key, this.#deps.now())
        this.synced(repo, number)
        if (checksChanged) this.#deps.events.publish('github:checks-changed', { repo, number })
      } catch (error) {
        if ((error as { code?: string }).code === 'rate_limited') this.#backoffUntil = this.#deps.now() + RATE_LIMIT_BACKOFF_MS
        throw error
      } finally {
        this.#inFlight.delete(key)
      }
    })()
    this.#inFlight.set(key, work)
    return work
  }

  synced(repo: string, number: number): void {
    const headSha = this.#deps.mirror.ref(repo, number)?.headSha ?? null
    this.#deps.events.publish('github:pr-synced', { repo, number, headSha } satisfies PrSynced)
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.#inFlight.values()])
  }
}
