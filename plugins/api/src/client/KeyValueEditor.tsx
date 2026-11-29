import { Index, Show } from 'solid-js'
import { IconButton } from '@gouda/ui/kit.tsx'
import type { KeyValue } from '../contract.ts'

/**
 * Name and value pairs, each with a checkbox to leave it out without losing it, and a blank row at the
 * end that becomes a pair once something is typed in it. Rows are kept by position, so typing never
 * loses focus.
 */
export function KeyValueEditor(props: {
  label: string
  rows: KeyValue[]
  onChange(rows: KeyValue[]): void
  namePlaceholder?: string
  valuePlaceholder?: string
  /** False for pairs that can't be switched off, only removed. */
  toggles?: boolean
}) {
  const shown = () => [...props.rows, { name: '', value: '', enabled: true }]
  const set = (index: number, change: Partial<KeyValue>) => {
    const next = shown().map((row, i) => (i === index ? { ...row, ...change } : row))
    props.onChange(next.filter((row, i) => i < props.rows.length || row.name || row.value))
  }
  const remove = (index: number) => props.onChange(props.rows.filter((_, i) => i !== index))
  return (
    <div class="api-kv" role="group" aria-label={props.label} data-toggles={props.toggles === false ? undefined : ''}>
      <Index each={shown()}>
        {(row, index) => {
          const last = () => index === props.rows.length
          return (
            <div class="api-kv-row" data-off={!row().enabled ? '' : undefined}>
              <Show when={props.toggles !== false}>
                <input
                  type="checkbox"
                  class="api-kv-check"
                  aria-label={`Send ${row().name || 'this row'}`}
                  checked={row().enabled}
                  disabled={last()}
                  style={{ visibility: last() ? 'hidden' : undefined }}
                  onChange={(e) => set(index, { enabled: e.currentTarget.checked })}
                />
              </Show>
              <input
                class="g-input api-kv-name"
                aria-label={`${props.namePlaceholder ?? 'Name'} ${index + 1}`}
                placeholder={props.namePlaceholder ?? 'Name'}
                spellcheck={false}
                autocomplete="off"
                value={row().name}
                onInput={(e) => set(index, { name: e.currentTarget.value })}
              />
              <input
                class="g-input api-kv-value"
                aria-label={`${props.valuePlaceholder ?? 'Value'} ${index + 1}`}
                placeholder={props.valuePlaceholder ?? 'Value'}
                spellcheck={false}
                autocomplete="off"
                value={row().value}
                onInput={(e) => set(index, { value: e.currentTarget.value })}
              />
              <span class="api-kv-remove" style={{ visibility: last() ? 'hidden' : undefined }}>
                <IconButton icon="x" size={12} title="Remove" tabIndex={last() ? -1 : 0} onClick={() => remove(index)} />
              </span>
            </div>
          )
        }}
      </Index>
    </div>
  )
}
