import { createSignal, type Accessor } from 'solid-js'
import { ApiError } from '@gouda/ui/errors.ts'
import type { PullText } from '../../contract.ts'
import type { Pull } from './state.ts'

/**
 * One of a pull request's text fields, edited in place. A save sends the value the edit began from,
 * and when GitHub's value has moved on since, `theirs` holds it until the user takes theirs or saves
 * theirs over. `text` holds what's typed, so a draft helper can keep it across remounts; an edit with
 * text left over from one opens again.
 */
export function createTextEdit(pull: Pull, field: keyof PullText, text: [Accessor<string>, (value: string) => void]) {
  const [value, setValue] = text
  const current = () => pull.pull()?.[field] ?? null
  const [editing, setEditing] = createSignal(value() !== '')
  const [theirs, setTheirs] = createSignal<{ value: string | null } | null>(null)
  const [saving, setSaving] = createSignal(false)
  let began: string | null | undefined

  const close = () => {
    setEditing(false)
    setTheirs(null)
    setValue('')
    began = undefined
  }
  const save = async (from = began === undefined ? current() : began) => {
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
      began = current()
      if (!editing() || !value()) setValue(began ?? '')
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
