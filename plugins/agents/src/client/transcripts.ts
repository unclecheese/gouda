import { createStore, produce } from 'solid-js/store'
import type { AgentEventRecord } from '../contract/events.ts'
import type { AgentsApi } from './api.ts'

/** Transcripts keyed by session, loaded on first view and kept current from `agents:event`. */
export function createTranscripts(api: AgentsApi) {
  const [state, setState] = createStore<Record<string, AgentEventRecord[]>>({})
  const loading = new Set<string>()

  const upsert = (record: AgentEventRecord) => {
    if (!state[record.sessionId]) return
    setState(produce((all) => {
      const list = all[record.sessionId]!
      const at = list.findIndex((r) => r.seq === record.seq)
      if (at >= 0) list[at] = record
      else if (!list.length || list[list.length - 1]!.seq < record.seq) list.push(record)
      else {
        list.push(record)
        list.sort((a, b) => a.seq - b.seq)
      }
    }))
  }
  const off = api.on('agents:event', upsert)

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
    dispose: off,
  }
}

export type Transcripts = ReturnType<typeof createTranscripts>
