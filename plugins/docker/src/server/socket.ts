import type { IPty } from 'node-pty'
import type { RawData, WebSocket } from 'ws'
import { isDockerRef, type DockerClientFrame, type DockerServerFrame } from '../contract.ts'
import type { SharedStreams, Subscription } from './shared-streams.ts'

export const MAX_EXEC_ID_CHARS = 128
export const MAX_INPUT_BYTES = 64 * 1024
export const MAX_EXECS_PER_CONNECTION = 8

const execId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_EXEC_ID_CHARS
const dimension = (value: unknown): value is number | undefined => value === undefined || (typeof value === 'number' && Number.isInteger(value))

/** Every payload reaches a child process, so each frame is checked on its own; anything malformed is dropped. */
export function parseFrame(raw: RawData, binary: boolean): DockerClientFrame | null {
  if (binary) return null
  let frame: Record<string, unknown>
  try {
    frame = JSON.parse(String(raw))
  } catch {
    return null
  }
  if (!frame || typeof frame !== 'object') return null
  const { channel, id, ref, cols, rows, data } = frame
  switch (channel) {
    case 'docker:logs:attach':
    case 'docker:logs:detach':
    case 'docker:stats:attach':
    case 'docker:stats:detach':
      return isDockerRef(id) ? { channel, id } : null
    case 'docker:exec:open':
      return execId(frame.execId) && isDockerRef(ref) && dimension(cols) && dimension(rows) ? { channel, execId: frame.execId, ref, cols: cols ?? 80, rows: rows ?? 24 } : null
    case 'docker:exec:resize':
      return execId(frame.execId) && dimension(cols) && dimension(rows) ? { channel, execId: frame.execId, cols: cols ?? 80, rows: rows ?? 24 } : null
    case 'docker:exec:in':
      return execId(frame.execId) && typeof data === 'string' && Buffer.byteLength(data) <= MAX_INPUT_BYTES ? { channel, execId: frame.execId, data } : null
    case 'docker:exec:kill':
      return execId(frame.execId) ? { channel, execId: frame.execId } : null
    default:
      return null
  }
}

const clamp = (value: number, min: number, max: number, fallback: number) => Math.max(min, Math.min(max, value || fallback))
export const execCols = (cols: number) => clamp(cols, 2, 500, 80)
export const execRows = (rows: number) => clamp(rows, 2, 300, 24)

export type ExecSpawner = (ref: string, cols: number, rows: number) => IPty

/** One renderer connection: its log and stats subscriptions and exec sessions, all torn down when it closes. */
export function serveSocket(ws: WebSocket, deps: { streams: SharedStreams; exec: ExecSpawner }): void {
  const subscriptions = new Map<string, Subscription>()
  const execs = new Map<string, IPty>()
  const send = (frame: DockerServerFrame) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame))
  }

  ws.on('message', (raw, binary) => {
    const frame = parseFrame(raw, binary)
    if (!frame) return
    try {
      switch (frame.channel) {
        case 'docker:logs:attach':
        case 'docker:stats:attach':
        case 'docker:logs:detach':
        case 'docker:stats:detach': {
          const kind = frame.channel.startsWith('docker:logs') ? 'logs' : 'stats'
          const key = `${kind}:${frame.id}`
          if (frame.channel.endsWith(':detach')) {
            subscriptions.get(key)?.stop()
            subscriptions.delete(key)
            return
          }
          if (subscriptions.has(key)) return
          const handle = deps.streams.attach(kind, frame.id, send, () => subscriptions.delete(key))
          if (handle.active) subscriptions.set(key, handle)
          return
        }
        case 'docker:exec:open': {
          const { execId } = frame
          if (execs.has(execId) || execs.size >= MAX_EXECS_PER_CONNECTION) return
          let pty: IPty
          try {
            pty = deps.exec(frame.ref, execCols(frame.cols), execRows(frame.rows))
          } catch {
            return send({ channel: 'docker:exec:exit', execId })
          }
          execs.set(execId, pty)
          pty.onData((data) => send({ channel: 'docker:exec:out', execId, data }))
          pty.onExit(() => {
            execs.delete(execId)
            send({ channel: 'docker:exec:exit', execId })
          })
          return
        }
        case 'docker:exec:in':
          return execs.get(frame.execId)?.write(frame.data)
        case 'docker:exec:resize':
          return execs.get(frame.execId)?.resize(execCols(frame.cols), execRows(frame.rows))
        case 'docker:exec:kill':
          return execs.get(frame.execId)?.kill()
      }
    } catch {}
  })
  ws.on('close', () => {
    for (const handle of subscriptions.values()) handle.stop()
    subscriptions.clear()
    for (const pty of execs.values()) {
      try {
        pty.kill()
      } catch {}
    }
    execs.clear()
  })
}
