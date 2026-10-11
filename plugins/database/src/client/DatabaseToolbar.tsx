import { Badge, Button, IconButton, Picker } from '@gouda/ui/kit.tsx'
import type { DatabaseSavedQuery } from '../contract.ts'
import { matchingQueries, savedQueryLabel } from './api.ts'

export type ConnectionStatus = 'connecting' | 'connected' | 'failed'

/** The Database tool's header: the connection, the saved queries picker, and Save, Generate, Run and Reconnect. Save, Generate and Run need a connection. */
export function DatabaseToolbar(props: {
  status: ConnectionStatus
  database: string
  savedQueries: DatabaseSavedQuery[]
  /** Whether the SQL editor has loaded, which Save, Generate and Run need. */
  editorReady: boolean
  running: boolean
  onLoadQuery(query: DatabaseSavedQuery): void
  onDeleteQuery(query: DatabaseSavedQuery): void
  onSave(): void
  onGenerate(): void
  onRun(): void
  onReconnect(): void
}) {
  const ready = () => props.editorReady && props.status === 'connected'
  return (
    <div class="database-toolbar">
      <span class="database-heading">Database</span>
      <Badge tone={props.status === 'connected' ? 'ok' : props.status === 'failed' ? 'danger' : 'neutral'}>
        {props.status === 'connected' ? props.database : props.status === 'connecting' ? 'Connecting…' : 'Not connected'}
      </Badge>
      <span class="spacer" />
      <Picker<DatabaseSavedQuery>
        label="Saved queries"
        icon="history"
        placeholder="Filter saved queries…"
        emptyText="No saved queries. Use Save to keep the one in the editor."
        results={(filter) => matchingQueries(props.savedQueries, filter)}
        rowLabel={savedQueryLabel}
        onSelect={(query) => props.onLoadQuery(query)}
        onRemove={(query) => props.onDeleteQuery(query)}
        removeLabel="Delete saved query"
      />
      <Button disabled={!ready()} onClick={() => props.onSave()}>
        Save
      </Button>
      <Button disabled={!ready()} onClick={() => props.onGenerate()}>
        Generate
      </Button>
      <Button variant="filled" icon="play" title="Run query ⌘↵" disabled={!ready() || props.running} onClick={() => props.onRun()}>
        Run
      </Button>
      <IconButton icon="refresh" title="Reconnect" onClick={() => props.onReconnect()} />
    </div>
  )
}
