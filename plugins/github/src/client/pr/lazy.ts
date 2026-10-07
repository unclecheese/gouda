import { createSignal, onCleanup, onMount, type Accessor } from 'solid-js'

/**
 * Whether an element has come within a screen of view, once and for good. Without an
 * IntersectionObserver everything counts as near.
 */
export function createNear(element: () => HTMLElement | undefined, root?: () => HTMLElement | undefined): Accessor<boolean> {
  const [near, setNear] = createSignal(typeof IntersectionObserver === 'undefined')
  onMount(() => {
    const el = element()
    if (near() || !el) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setNear(true)
        observer.disconnect()
      }
    }, { root: root?.() ?? null, rootMargin: '100% 0px' })
    observer.observe(el)
    onCleanup(() => observer.disconnect())
  })
  return near
}

/** Text kept in local storage under `key` as it's typed, so it outlives a remount. */
export function createDraft(key: string): [Accessor<string>, (value: string) => void] {
  const read = () => {
    try {
      return localStorage.getItem(key) ?? ''
    } catch {
      return ''
    }
  }
  const [value, setValue] = createSignal(read())
  const set = (next: string) => {
    setValue(next)
    try {
      if (next) localStorage.setItem(key, next)
      else localStorage.removeItem(key)
    } catch {
      // Without storage the draft lasts until the tool closes.
    }
  }
  return [value, set]
}
