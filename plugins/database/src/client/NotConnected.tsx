import { createSignal, Show } from 'solid-js'
import { Button, EmptyState } from '@gouda/ui/kit.tsx'
import { ApiError, messageOf } from '@gouda/ui/errors.ts'
import { urlSourceLabel, type DatabaseRefusal } from '../contract.ts'

/** Why the tool isn't connected: one of the service's refusals, or any other failure in its own words. */
export type ConnectFailure = DatabaseRefusal | { error: 'unknown'; detail: string }

const REFUSALS = new Set<string>(['no_database', 'database_unreachable', 'database_auth', 'database_missing', 'database_url_failed', 'database_error'])

export const connectFailure = (error: unknown): ConnectFailure =>
  error instanceof ApiError && REFUSALS.has(error.code)
    ? ({ ...error.details, error: error.code } as DatabaseRefusal)
    : { error: 'unknown', detail: messageOf(error) }

type Explanation = { title: string; body: string; retry: boolean; settings: boolean; ask?: { label: string; text: string } }

const explain = (failure: ConnectFailure): Explanation => {
  const from = 'source' in failure ? ` (from ${urlSourceLabel(failure.source)})` : ''
  switch (failure.error) {
    case 'database_unreachable': {
      const at = `${failure.host}:${failure.port}`
      return {
        title: "Can't reach the database",
        body: `Nothing is answering at ${at}${from}.`,
        retry: true,
        settings: true,
        ask: { label: 'Ask Claude to start it', text: `The database at ${at} isn't running. Start it.` },
      }
    }
    case 'database_auth':
      return { title: 'The database refused the login', body: `It turned down the password or role for ${failure.user}${from}.`, retry: true, settings: true }
    case 'database_missing':
      return {
        title: `There's no database called ${failure.database}`,
        body: `The server answered, but has no database by that name${from}.`,
        retry: true,
        settings: false,
        ask: { label: 'Ask Claude to create it', text: `The database ${failure.database} doesn't exist. Create it.` },
      }
    case 'no_database':
      return {
        title: 'No database set up',
        body: "Set a connection URL command in Database settings, whose last line of output is the URL, or add DATABASE_URL to the worktree's .env.",
        retry: false,
        settings: true,
      }
    case 'database_url_failed':
      return { title: "Couldn't work out the connection URL", body: `No usable postgres:// URL came from ${urlSourceLabel(failure.source)}.`, retry: false, settings: true }
    default:
      return { title: "Couldn't connect to the database", body: `The connection failed${from}.`, retry: true, settings: true }
  }
}

/** What the Database tool shows instead of its editor while it can't connect: what's wrong in plain words, and the next steps. */
export function NotConnected(props: {
  failure: ConnectFailure
  retrying: boolean
  /** Whether the worktree has stopped Docker containers to offer starting. */
  stoppedContainers: boolean
  starting: boolean
  startError: string | null
  onRetry(): void
  onStartContainers(): void
  onOpenSettings?(): void
  onAskClaude?(text: string): void
}) {
  const [details, setDetails] = createSignal(false)
  const explanation = () => explain(props.failure)
  const detail = () => ('detail' in props.failure ? props.failure.detail : '')

  return (
    <EmptyState
      icon="database"
      title={explanation().title}
      body={explanation().body}
      action={
        <>
          <div class="database-empty-actions">
            <Show when={explanation().retry}>
              <Button variant="filled" disabled={props.retrying} onClick={() => props.onRetry()}>Try again</Button>
            </Show>
            <Show when={props.failure.error === 'database_unreachable' && props.stoppedContainers}>
              <Button icon="docker" disabled={props.starting} onClick={() => props.onStartContainers()}>{props.starting ? 'Starting…' : 'Start containers'}</Button>
            </Show>
            <Show when={explanation().settings && props.onOpenSettings}>
              {(open) => <Button onClick={() => open()()}>Database settings</Button>}
            </Show>
            <Show when={props.onAskClaude && explanation().ask}>
              {(ask) => <Button icon="send" onClick={() => props.onAskClaude?.(ask().text)}>{ask().label}</Button>}
            </Show>
          </div>
          <Show when={props.startError}>{(message) => <p class="database-empty-error" role="alert">{`Couldn't start the containers: ${message()}`}</p>}</Show>
          <Show when={detail()}>
            <Button variant="quiet" aria-expanded={details()} onClick={() => setDetails(!details())}>{details() ? 'Hide details' : 'Show details'}</Button>
            <Show when={details()}><pre class="database-empty-detail">{detail()}</pre></Show>
          </Show>
        </>
      }
    />
  )
}
