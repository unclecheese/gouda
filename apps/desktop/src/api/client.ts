export type Endpoint = { port: number; token: string }

export type EventHandler = (payload: any, channel: string) => void

export type RequestOptions = { signal?: AbortSignal }

export type ApiClient = {
  get<T>(path: string): Promise<T>
  /** A GET for raw bytes, such as an image to show through `URL.createObjectURL`. */
  blob(path: string): Promise<Blob>
  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  patch<T>(path: string, body: unknown): Promise<T>
  del<T>(path: string): Promise<T>
  /** `channel` may end in `*` to match a prefix. `socket:reconnected` fires here, not from the service, when the events socket comes back after a drop. */
  on(channel: string, handler: EventHandler): () => void
  /** An authenticated WebSocket URL for a service path. */
  socketUrl(path: string): string
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function createApiClient(endpoint: Endpoint): ApiClient & { close(): void } {
  const base = `http://127.0.0.1:${endpoint.port}`
  const handlers = new Map<string, Set<EventHandler>>()
  let socket: WebSocket | null = null
  let closed = false
  let opened = false

  const dispatch = (channel: string, payload: unknown) => {
    for (const [pattern, set] of handlers) {
      const matches = pattern.endsWith('*') ? channel.startsWith(pattern.slice(0, -1)) : pattern === channel
      if (matches) for (const handler of set) handler(payload, channel)
    }
  }

  const connect = () => {
    if (closed) return
    socket = new WebSocket(`ws://127.0.0.1:${endpoint.port}/v1/events?token=${endpoint.token}`)
    socket.onopen = () => {
      if (opened) dispatch('socket:reconnected', null)
      opened = true
    }
    socket.onmessage = (message) => {
      const { channel, payload } = JSON.parse(message.data as string) as { channel: string; payload: unknown }
      dispatch(channel, payload)
    }
    socket.onclose = () => {
      if (!closed) setTimeout(connect, 500)
    }
  }
  connect()

  async function send(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<Response> {
    const res = await fetch(base + path, {
      method,
      signal: options.signal,
      headers: {
        authorization: `Bearer ${endpoint.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    if (!res.ok) {
      const data = await res.json().catch(() => null)
      throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? res.statusText)
    }
    return res
  }

  async function request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
    const text = await (await send(method, path, body, options)).text()
    return (text ? JSON.parse(text) : null) as T
  }

  return {
    get: (path) => request('GET', path),
    blob: async (path) => (await send('GET', path)).blob(),
    post: (path, body, options) => request('POST', path, body ?? {}, options),
    put: (path, body) => request('PUT', path, body),
    patch: (path, body) => request('PATCH', path, body),
    del: (path) => request('DELETE', path),
    socketUrl: (path) => `ws://127.0.0.1:${endpoint.port}${path}?token=${endpoint.token}`,
    on(channel, handler) {
      const set = handlers.get(channel) ?? new Set()
      set.add(handler)
      handlers.set(channel, set)
      return () => set.delete(handler)
    },
    close() {
      closed = true
      socket?.close()
    },
  }
}
