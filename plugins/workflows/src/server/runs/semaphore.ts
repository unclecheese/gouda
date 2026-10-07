type Scope = { key: string; limit: number }

/** Slots shared across the service, with an optional lower limit per key. Waiting work queues in order,
 *  and a key already at its own limit is passed over so it never holds back another key's work. */
export class Semaphore {
  readonly #limit: number
  readonly #queue: { ready: () => void; scope?: Scope }[] = []
  readonly #keys = new Map<string, number>()
  #active = 0

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('Semaphore limit must be a positive integer.')
    this.#limit = limit
  }

  async use<T>(signal: AbortSignal, work: () => Promise<T>, scope?: Scope): Promise<T> {
    await this.#acquire(signal, scope)
    try {
      return await work()
    } finally {
      this.#release(scope?.key)
    }
  }

  #acquire(signal: AbortSignal, scope?: Scope): Promise<void> {
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
    if (this.#available(scope)) {
      this.#take(scope)
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      const ready = () => {
        signal.removeEventListener('abort', abort)
        this.#take(scope)
        resolve()
      }
      const abort = () => {
        const index = this.#queue.findIndex((entry) => entry.ready === ready)
        if (index >= 0) this.#queue.splice(index, 1)
        reject(new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', abort, { once: true })
      this.#queue.push({ ready, scope })
    })
  }

  #available(scope?: Scope): boolean {
    return this.#active < this.#limit && (!scope || (this.#keys.get(scope.key) ?? 0) < scope.limit)
  }

  #take(scope?: Scope): void {
    this.#active++
    if (scope) this.#keys.set(scope.key, (this.#keys.get(scope.key) ?? 0) + 1)
  }

  #release(key?: string): void {
    this.#active--
    if (key) {
      const active = (this.#keys.get(key) ?? 1) - 1
      if (active) this.#keys.set(key, active)
      else this.#keys.delete(key)
    }
    for (let index = 0; index < this.#queue.length && this.#active < this.#limit;) {
      const entry = this.#queue[index]!
      if (!this.#available(entry.scope)) {
        index++
        continue
      }
      this.#queue.splice(index, 1)
      entry.ready()
    }
  }
}
