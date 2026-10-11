import { createSignal, type Accessor } from 'solid-js'
import { ApiError } from '@gouda/ui/errors.ts'
import type { PullText } from '../../contract.ts'
import type { Pull } from './state.ts'

/**
 * One of a pull request's text fields, edited in place. A save sends the value the edit began from,
 * and when GitHub's value has moved on since, `theirs` holds it until the user takes theirs or saves
 * theirs over. `text` holds what's typed and `base` the value it began from, so a draft helper can keep
 * both across remounts; an edit with text left over from one opens again.
 */
export function createTextEdit(
  pull: Pull,
  field: keyof PullText,
  text: [Accessor<string>, (value: string) => void],
  base: [Accessor<string | null | undefined>, (value: string | null | undefined) => void] = createSignal<string | null | undefined>(),
) {
  const [value, setValue] = text
  const [began, setBegan] = base
  const current = () => pull.pull()?.[field] ?? null
  const [editing, setEditing] = createSignal(value() !== '')
  const [theirs, setTheirs] = createSignal<{ value: string | null } | null>(null)
  const [saving, setSaving] = createSignal(false)
  if (!editing()) setBegan(undefined)

  const close = () => {
    setEditing(false)
    setTheirs(null)
    setValue('')
    setBegan(undefined)
  }
  const save = async (from = began() ?? null) => {
    if (saving() || (field === 'title' && !value().trim())) return
    if (value() === (from ?? '')) return close()
    setSaving(true)
    try {
      await pull.patch('', { [field]: value(), base: { [field]: from } })
      close()
      await pull.load()
    } catch (error) {
      const moved = error instanceof ApiError && error.code === 'pull_edited' ? (error.details.current as Partial<PullText> | undefined) : undefined
      if (moved && field in moved) setTheirs({ value: moved[field] ?? null })
      else pull.setActionFailure(error)
    } finally {
      setSaving(false)
    }
  }

  return {
    editing,
    value,
    setValue,
    saving,
    theirs,
    start: () => {
      if (began() === undefined) setBegan(current())
      if (!editing() || !value()) setValue(began() ?? '')
      setEditing(true)
    },
    save: () => save(),
    cancel: close,
    keepMine: () => save(theirs()?.value ?? null),
    useTheirs: () => {
      close()
      void pull.load()
    },
  }
}

export type TextEdit = ReturnType<typeof createTextEdit>
