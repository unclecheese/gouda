import type { DockerServerFrame } from '../contract.ts'
import { LogTail } from '../log-tail.ts'
import { parseStatsLine } from './parse.ts'

type Kind = 'logs' | 'stats'
type Subscriber = { send(frame: DockerServerFrame): void; end(): void }
type Producer = { subscribers: Set<Subscriber>; handle?: { stop(): void }; replay?: LogTail; sample?: DockerServerFrame }
export type StreamSource = { openStream(kind: Kind, ref: string, onLine: (line: string) => void, onEnd: () => void): { stop(): void } }
export type Subscription = { readonly active: boolean; stop(): void }

/** One producer per kind and container, shared by every viewer. A late joiner gets the recent log text, or the latest stats sample. */
export class SharedStreams {
  readonly #producers = new Map<string, Producer>()
  readonly #source: StreamSource

  constructor(source: StreamSource) {
    this.#source = source
  }

  attach(kind: Kind, id: string, send: Subscriber['send'], end: Subscriber['end']): Subscription {
    const key = `${kind}:${id}`
    const subscriber = { send, end }
    let producer = this.#producers.get(key)
    if (producer) {
      producer.subscribers.add(subscriber)
      const replay = producer.replay?.text()
      if (replay) send({ channel: 'docker:log', id, data: replay })
      if (producer.sample) send(producer.sample)
    } else {
      const owned: Producer = { subscribers: new Set([subscriber]), ...(kind === 'logs' ? { replay: new LogTail() } : {}) }
      producer = owned
      this.#producers.set(key, owned)
      try {
        owned.handle = this.#source.openStream(kind, id, (line) => {
          if (this.#producers.get(key) !== owned) return
          let frame: DockerServerFrame
          if (kind === 'logs') {
            owned.replay!.append(line)
            frame = { channel: 'docker:log', id, data: line }
          } else {
            const sample = parseStatsLine(line)
            if (!sample) return
            frame = { channel: 'docker:stats', id, sample }
            owned.sample = frame
          }
          for (const sub of owned.subscribers) sub.send(frame)
        }, () => {
          if (this.#producers.get(key) !== owned) return
          this.#producers.delete(key)
          for (const sub of owned.subscribers) {
            sub.send({ channel: 'docker:stream-end', id, kind })
            sub.end()
          }
          owned.subscribers.clear()
        })
      } catch (error) {
        if (this.#producers.get(key) === owned) this.#producers.delete(key)
        owned.subscribers.clear()
        throw error
      }
      if (!owned.subscribers.size) owned.handle.stop()
    }
    const owned = producer
    return {
      get active() {
        return owned.subscribers.has(subscriber)
      },
      stop: () => {
        if (!owned.subscribers.delete(subscriber) || owned.subscribers.size) return
        if (this.#producers.get(key) === owned) this.#producers.delete(key)
        owned.handle?.stop()
      },
    }
  }
}
