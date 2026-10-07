import { For, Show } from 'solid-js'
import { Facts } from '@gouda/ui/kit.tsx'
import type { StepBodyProps } from './bodies.ts'

type QueryOutput = { sql?: string; columns?: string[]; rows?: Array<Array<string | null>>; rowCount?: number | null; truncated?: boolean }

const rowsFact = (output: QueryOutput): string => {
  const shown = output.rows?.length ?? 0
  return output.truncated ? `The first ${shown}; the cap cut the rest` : String(output.rowCount ?? shown)
}

/** The SQL the step ran, and the rows it read. A failed step has only the SQL. */
export function QueryBody(props: StepBodyProps) {
  const output = () => props.step.structured as QueryOutput | null
  return (
    <div class="workflows-query">
      <Show when={output()?.columns}>
        <Facts grouping="rows" items={[{ label: 'Rows', value: rowsFact(output()!) }]} />
      </Show>
      <Show when={output()?.sql}>
        {(sql) => <pre class="workflows-code" aria-label="SQL">{sql()}</pre>}
      </Show>
      <Show when={output()?.columns}>
        {(columns) => (
          <div class="workflows-grid-wrap">
            <table class="workflows-grid" aria-label="Query rows">
              <thead>
                <tr><For each={columns()}>{(column) => <th>{column}</th>}</For></tr>
              </thead>
              <tbody>
                <For each={output()?.rows ?? []}>
                  {(row) => (
                    <tr>
                      <For each={row}>{(value) => <td data-null={value === null ? '' : undefined} title={value ?? undefined}>{value ?? 'NULL'}</td>}</For>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        )}
      </Show>
    </div>
  )
}
