import type { EventBus } from '@gouda/server/events.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { PrSynced, PullDetail, PullFiles } from '../contract.ts'
import type { AccountStore } from './account.ts'
import type { BlobStore } from './blobs.ts'
import type { GitHubClient } from './client.ts'
import { failure } from './errors.ts'
import type { PrMirror } from './mirror.ts'
import { fetchFiles } from './files-fetch.ts'
import { fetchPullComposite } from './pr-fetch.ts'

export const STALE_AFTER_MS = 45_000
const RATE_LIMIT_BACKOFF_MS = 60_000

export type PullDeps = { client: GitHubClient; accounts: AccountStore; mirror: PrMirror; blobs: BlobStore; events: EventBus; now: () => number }

/** A worktree's linked pull request, with what was read of it. `repo` is `owner/name`, lower case. */
export type WorktreePull<T> = T & { repo: string; number: number; url: string }

export const detailResource = (repo: string, number: number) => `pr:${repo}#${number}`
export const filesResource = (repo: string, number: number) => `files:${repo}#${number}`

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
    return this.#serve(detailResource(repo, number), () => this.#deps.mirror.read(repo, number), () => this.refresh(repo, number), options.force)
  }

  async files(repo: string, number: number, options: { force?: boolean } = {}): Promise<PullFiles> {
    const { mirror, blobs } = this.#deps
    const resource = filesResource(repo, number)
    const held = await this.#serve(resource, () => mirror.files(repo, number, resource), () => this.#refreshFiles(repo, number), options.force)
    return {
      completeness: held.completeness,
      files: held.files.map(({ patchKey, ...file }) => ({ ...file, patch: patchKey ? blobs.get(patchKey) : null })),
    }
  }

  /** Serve-then-revalidate over one mirrored resource. */
  async #serve<T>(resource: string, read: () => T | null, refresh: () => Promise<void>, force = false): Promise<T> {
    const { mirror, now } = this.#deps
    const fetchedAt = mirror.fetchedAt(resource)
    const held = fetchedAt != null ? read() : null
    if (!held) {
      await refresh()
      return read()!
    }
    // A sign-in GitHub turned down won't mend by itself, so a forced read says so rather than answering from the mirror.
    if (force) await refresh().catch((error: unknown) => {
      if (error instanceof HttpError && error.code === 'reauth') throw error
    })
    else if (now() - fetchedAt! > STALE_AFTER_MS && now() >= this.#backoffUntil) refresh().catch(() => {})
    return read() ?? held
  }

  #refreshFiles(repo: string, number: number): Promise<void> {
    return this.#once(filesResource(repo, number), async () => {
      const { files, completeness } = await fetchFiles(this.#deps.client, await this.token(), repo, number)
      const rows = files.map((f) => ({
        path: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        sha: f.sha,
        patchKey: f.patch != null ? this.#deps.blobs.put(f.patch) : null,
      }))
      this.#deps.mirror.writeFiles(repo, number, rows, completeness, filesResource(repo, number), this.#deps.now())
      this.synced(repo, number)
    })
  }

  /** Fetches one pull from GitHub and swaps it into the mirror. Concurrent calls share one fetch. */
  refresh(repo: string, number: number): Promise<void> {
    const key = detailResource(repo, number)
    return this.#once(key, async () => {
      const composite = await fetchPullComposite(this.#deps.client, await this.token(), repo, number)
      const before = this.#deps.mirror.ref(repo, number)?.headSha
      const { checksChanged } = this.#deps.mirror.write(repo, number, composite, key, this.#deps.now())
      if (before !== undefined && before !== composite.headRefOid) this.#deps.mirror.invalidate(filesResource(repo, number))
      this.synced(repo, number)
      if (checksChanged) this.#deps.events.publish('github:checks-changed', { repo, number })
    })
  }

  /** Runs one fetch per resource at a time; a rate limit holds background refreshes off for a minute. */
  #once(key: string, work: () => Promise<void>): Promise<void> {
    const running = this.#inFlight.get(key)
    if (running) return running
    const task = (async () => {
      try {
        await work()
      } catch (error) {
        if ((error as { code?: string }).code === 'rate_limited') this.#backoffUntil = this.#deps.now() + RATE_LIMIT_BACKOFF_MS
        throw error
      } finally {
        this.#inFlight.delete(key)
      }
    })()
    this.#inFlight.set(key, task)
    return task
  }

  /** A file's full text at a git blob sha, for expanding the lines between hunks. */
  async blob(repo: string, sha: string): Promise<string> {
    const cached = this.#deps.blobs.get(`git-${sha}`)
    if (cached != null) return cached
    const res = await this.#deps.client.restOk(await this.token(), `/repos/${repo}/git/blobs/${sha}`)
    const body = (await res.json()) as { content?: string; encoding?: string }
    const text = body.encoding === 'base64' ? Buffer.from(body.content ?? '', 'base64').toString('utf8') : body.content ?? ''
    this.#deps.blobs.set(`git-${sha}`, text)
    return text
  }

  /** After a write the mirror can't patch in: its detail is read afresh next time, and the pull is announced as synced. */
  written(repo: string, number: number): void {
    this.#deps.mirror.invalidate(detailResource(repo, number))
    this.synced(repo, number)
  }

  synced(repo: string, number: number): void {
    const headSha = this.#deps.mirror.ref(repo, number)?.headSha ?? null
    this.#deps.events.publish('github:pr-synced', { repo, number, headSha } satisfies PrSynced)
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.#inFlight.values())
  }
}
