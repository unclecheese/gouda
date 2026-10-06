export type EventListener = (channel: string, payload: unknown) => void

export class EventBus {
  #listeners = new Set<EventListener>()

  publish(channel: string, payload: unknown = {}): void {
    for (const listener of this.#listeners) listener(channel, payload)
  }

  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }
}
