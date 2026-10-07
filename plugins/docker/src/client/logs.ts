import { createSignal, type Accessor } from 'solid-js'
import { LogTail } from '../log-tail.ts'
import type { DockerApi } from './api.ts'
import { dockerSocket } from './socket.ts'

/** Visible logs repaint at most 20 times a second. */
const PUBLISH_MS = 50
/** Background `docker logs -f` attachments kept open. */
const MAX_BUFFERS = 8

type Entry = { text: Accessor<string>; ended: Accessor<boolean>; clear(): void; detach(): void; stamp: number }
export type LogBuffer = Pick<Entry, 'text' | 'ended' | 'clear'>

let clock = 0
const buffers = new Map<string, Entry>()

/**
 * A container's log, kept for the app session so returning to the Logs tab shows the same text,
 * Clear included, instead of a fresh tail. A stream that ended is reopened on next use.
 */
export function logBuffer(api: DockerApi, id: string): LogBuffer {
  let entry = buffers.get(id)
  if (entry?.ended()) {
    entry.detach()
    buffers.delete(id)
    entry = undefined
  }
  if (!entry) {
    const tail = new LogTail()
    const [version, setVersion] = createSignal(0)
    const [ended, setEnded] = createSignal(false)
    let timer: ReturnType<typeof setTimeout> | undefined
    const publish = () => {
      timer = undefined
      setVersion((v) => v + 1)
    }
    const off = dockerSocket(api).attach('logs', id, (event) => {
      if (event.kind === 'log') {
        tail.append(event.data)
        timer ??= setTimeout(publish, PUBLISH_MS)
      } else if (event.kind === 'reset') {
        tail.clear()
      } else if (event.kind === 'end') {
        clearTimeout(timer)
        publish()
        setEnded(true)
      }
    })
    entry = {
      text: () => {
        version()
        return tail.text()
      },
      ended,
      clear: () => {
        tail.clear()
        clearTimeout(timer)
        publish()
      },
      detach: () => {
        off()
        clearTimeout(timer)
        setEnded(true)
      },
      stamp: 0,
    }
    buffers.set(id, entry)
    if (buffers.size > MAX_BUFFERS) {
      const [oldest] = [...buffers.entries()].filter(([key]) => key !== id).sort((a, b) => a[1].stamp - b[1].stamp)
      if (oldest) {
        oldest[1].detach()
        buffers.delete(oldest[0])
      }
    }
  }
  entry.stamp = ++clock
  return entry
}
