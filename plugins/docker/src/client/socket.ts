import type { DockerClientFrame, DockerServerFrame, DockerStatsSample } from '../contract.ts'
import type { DockerApi } from './api.ts'

export type StreamEvent = { kind: 'log'; data: string } | { kind: 'stats'; sample: DockerStatsSample } | { kind: 'end' } | { kind: 'reset' }
export type ExecEvent = { kind: 'out'; data: string } | { kind: 'exit' }
type Stream = { kind: 'logs' | 'stats'; id: string; listeners: Set<(event: StreamEvent) => void> }

/**
 * One WebSocket to the service for every Docker stream. The first listener to a stream attaches it and
 * the last detaches it; streams are attached again after a reconnect, and their listeners reset first since
 * the service replays the tail. Exec sessions die with the socket.
 */
class DockerSocket {
  readonly #url: string
  #ws: WebSocket | null = null
  #queue: string[] = []
  readonly #streams = new Map<string, Stream>()
  readonly #execs = new Map<string, (event: ExecEvent) => void>()

  constructor(url: string) {
    this.#url = url
  }

  #connect(): WebSocket {
    if (this.#ws) return this.#ws
    const ws = new WebSocket(this.#url)
    this.#ws = ws
    ws.onopen = () => {
      for (const { kind, id, listeners } of this.#streams.values()) {
        listeners.forEach((cb) => cb({ kind: 'reset' }))
        ws.send(JSON.stringify({ channel: `docker:${kind}:attach`, id }))
      }
      for (const frame of this.#queue.splice(0)) ws.send(frame)
    }
    ws.onmessage = (message) => this.#receive(JSON.parse(String(message.data)) as DockerServerFrame)
    ws.onclose = () => {
      if (this.#ws !== ws) return
      this.#ws = null
      this.#queue = []
      const execs = [...this.#execs.values()]
      this.#execs.clear()
      for (const callback of execs) callback({ kind: 'exit' })
      if (this.#streams.size) setTimeout(() => this.#streams.size && this.#connect(), 1_000)
    }
    return ws
  }

  #send(frame: DockerClientFrame): void {
    const ws = this.#connect()
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame))
    else this.#queue.push(JSON.stringify(frame))
  }

  #receive(frame: DockerServerFrame): void {
    switch (frame.channel) {
      case 'docker:log':
        return this.#streams.get(`logs:${frame.id}`)?.listeners.forEach((cb) => cb({ kind: 'log', data: frame.data }))
      case 'docker:stats':
        return this.#streams.get(`stats:${frame.id}`)?.listeners.forEach((cb) => cb({ kind: 'stats', sample: frame.sample }))
      case 'docker:stream-end': {
        const stream = this.#streams.get(`${frame.kind}:${frame.id}`)
        this.#streams.delete(`${frame.kind}:${frame.id}`)
        return stream?.listeners.forEach((cb) => cb({ kind: 'end' }))
      }
      case 'docker:exec:out':
        return this.#execs.get(frame.execId)?.({ kind: 'out', data: frame.data })
      case 'docker:exec:exit': {
        const callback = this.#execs.get(frame.execId)
        this.#execs.delete(frame.execId)
        return callback?.({ kind: 'exit' })
      }
    }
  }

  attach(kind: 'logs' | 'stats', id: string, listener: (event: StreamEvent) => void): () => void {
    const key = `${kind}:${id}`
    let stream = this.#streams.get(key)
    if (!stream) {
      stream = { kind, id, listeners: new Set() }
      this.#streams.set(key, stream)
      const ws = this.#connect()
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ channel: `docker:${kind}:attach`, id }))
    }
    const owned = stream
    owned.listeners.add(listener)
    return () => {
      if (!owned.listeners.delete(listener) || owned.listeners.size || this.#streams.get(key) !== owned) return
      this.#streams.delete(key)
      if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ channel: `docker:${kind}:detach`, id }))
    }
  }

  exec(execId: string, ref: string, size: { cols: number; rows: number }, listener: (event: ExecEvent) => void) {
    this.#execs.set(execId, listener)
    this.#send({ channel: 'docker:exec:open', execId, ref, ...size })
    return {
      input: (data: string) => this.#execs.has(execId) && this.#send({ channel: 'docker:exec:in', execId, data }),
      resize: (cols: number, rows: number) => this.#execs.has(execId) && this.#send({ channel: 'docker:exec:resize', execId, cols, rows }),
      kill: () => {
        if (this.#execs.delete(execId)) this.#send({ channel: 'docker:exec:kill', execId })
      },
    }
  }
}

const sockets = new WeakMap<DockerApi, DockerSocket>()

export function dockerSocket(api: DockerApi): DockerSocket {
  let socket = sockets.get(api)
  if (!socket) sockets.set(api, (socket = new DockerSocket(api.socketUrl('/v1/docker/socket'))))
  return socket
}
