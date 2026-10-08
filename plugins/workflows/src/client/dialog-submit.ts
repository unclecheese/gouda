import { createSignal } from 'solid-js'
import { errorText } from './api.ts'

/** A dialog's submit: busy while it runs, closes the dialog once it's done, and keeps why it was refused. */
export function dialogSubmit(onClose: () => void) {
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const submit = async (action: () => Promise<void>) => {
    if (busy()) return
    setBusy(true)
    setError(null)
    try {
      await action()
      onClose()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, submit }
}
