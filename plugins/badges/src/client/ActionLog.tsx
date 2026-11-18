import { createSignal, onCleanup, type Accessor } from 'solid-js'
import type { Tone } from '@gouda/ui/kit.tsx'
import { LogHead, LogPart, LogScroll } from '@gouda/ui/log.tsx'
import type { BadgeActionLog, BadgeActionLogStatus, BadgeActionOutput } from '../contract.ts'
import type { BadgesApi } from './api.ts'

const LABELS: Record<BadgeActionLogStatus, string> = { running: 'Running', done: 'Done', failed: 'Failed' }
const TONES: Record<BadgeActionLogStatus, Tone> = { running: 'accent', done: 'ok', failed: 'danger' }

export const actionLogTone = (log: BadgeActionLog): Tone => TONES[log.status]
export const actionLogStatus = (log: BadgeActionLog): string => LABELS[log.status]
export const actionLogTitle = (log: BadgeActionLog): string => `${log.badge}: ${log.action}`

/** The worktree's command action logs, newest first, kept up to date as actions start, put out and end. Null until read. */
export function actionLogs(api: BadgesApi, worktreeId: string, onError: (error: unknown) => void): Accessor<BadgeActionLog[] | null> {
  const [logs, setLogs] = createSignal<BadgeActionLog[] | null>(null)
  const pending: Array<(all: BadgeActionLog[]) => BadgeActionLog[]> = []
  const change = (edit: (all: BadgeActionLog[]) => BadgeActionLog[]) => (logs() ? setLogs(edit(logs()!)) : pending.push(edit))
  api.get<BadgeActionLog[]>(`/v1/worktrees/${worktreeId}/badges/logs`).then(
    (read) => setLogs(pending.reduce((all, edit) => edit(all), read)),
    (error) => {
      setLogs([])
      onError(error)
    },
  )
  onCleanup(api.on('badges:action-log', (log: BadgeActionLog) => {
    if (log.worktreeId !== worktreeId) return
    change((all) => (all.some((each) => each.id === log.id) ? all.map((each) => (each.id === log.id ? log : each)) : [log, ...all]))
  }))
  onCleanup(api.on('badges:action-output', (chunk: BadgeActionOutput) => {
    if (chunk.worktreeId !== worktreeId) return
    change((all) => all.map((each) => (each.id === chunk.logId && each.status === 'running' ? { ...each, output: each.output + chunk.text } : each)))
  }))
  return logs
}

const duration = (log: BadgeActionLog, now: number) => {
  const seconds = Math.max(0, Math.round(((log.endedAt ?? now) - log.startedAt) / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`
}

/** A command action's run as a log: the command as it ran, what it put out as it came, and why it failed. */
export function ActionLogView(props: { log: BadgeActionLog }) {
  const [now, setNow] = createSignal(Date.now())
  const tick = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(tick))
  const log = () => props.log
  return (
    <>
      <LogHead tone={actionLogTone(log())} title={actionLogTitle(log())} meta={`${actionLogStatus(log())} · ${duration(log(), now())}`} />
      <LogScroll label={`${actionLogTitle(log())} log`}>
        <LogPart tone={actionLogTone(log())} title={`$ ${log().command}`} meta="" text={log().output} error={log().error} />
      </LogScroll>
    </>
  )
}
