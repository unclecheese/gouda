import { createStore, produce } from 'solid-js/store'
import type { AgentEventRecord, QueueChanged, QueuedPrompt } from '../contract/events.ts'
import type { AgentsApi } from './api.ts'

/**
 * Transcripts keyed by session, loaded on first view and kept current from `agents:event`, with the
 * prompts each session has queued, kept current from `agents:queue` and read again when the events socket
 * comes back, since a service that restarted meanwhile has none of the queue it held.
 */
export function createTranscripts(api: AgentsApi) {
  const [state, setState] = createStore<Record<string, AgentEventRecord[]>>({})
  const [queues, setQueues] = createStore<Record<string, QueuedPrompt[]>>({})
  const loading = new Set<string>()
  const heard = new Set<string>()

  const upsert = (record: AgentEventRecord) => {
    if (!state[record.sessionId]) return
    setState(produce((all) => {
      const list = all[record.sessionId]!
      if (!list.length || list[list.length - 1]!.seq < record.seq) return void list.push(record)
      // An update is almost always to one of the latest records, so the search starts from the end.
      const at = list.findLastIndex((r) => r.seq === record.seq)
      if (at >= 0) list[at] = record
      else {
        list.push(record)
        list.sort((a, b) => a.seq - b.seq)
      }
    }))
  }
  const off = api.on('agents:event', upsert)
  const offQueue = api.on('agents:queue', ({ sessionId, queue }: QueueChanged) => {
    heard.add(sessionId)
    setQueues(sessionId, queue)
  })
  const readQueue = (sessionId: string) => {
    heard.delete(sessionId)
    api.get<QueuedPrompt[]>(`/v1/sessions/${sessionId}/queue`)
      // A change heard while the read was in flight is newer than what it read.
      .then((queue) => {
        if (!heard.has(sessionId)) setQueues(sessionId, queue)
      })
      .catch(() => undefined)
  }
  const offSocket = api.on('socket:reconnected', () => {
    for (const sessionId of Object.keys(queues)) readQueue(sessionId)
  })

  const load = async (sessionId: string) => {
    if (loading.has(sessionId)) return
    loading.add(sessionId)
    try {
      const records = await api.get<AgentEventRecord[]>(`/v1/sessions/${sessionId}/events`)
      setState(sessionId, (existing) => {
        // Keep anything that streamed in while the read was in flight.
        const merged = new Map(records.map((r) => [r.seq, r]))
        for (const r of existing ?? []) merged.set(r.seq, r)
        return [...merged.values()].sort((a, b) => a.seq - b.seq)
      })
    } finally {
      loading.delete(sessionId)
    }
  }

  return {
    records(sessionId: string): AgentEventRecord[] {
      if (!state[sessionId]) {
        setState(sessionId, [])
        void load(sessionId)
      }
      return state[sessionId] ?? []
    },
    queued(sessionId: string): QueuedPrompt[] {
      if (!queues[sessionId]) {
        setQueues(sessionId, [])
        readQueue(sessionId)
      }
      return queues[sessionId] ?? []
    },
    dispose() {
      off()
      offQueue()
      offSocket()
    },
  }
}

export type Transcripts = ReturnType<typeof createTranscripts>
