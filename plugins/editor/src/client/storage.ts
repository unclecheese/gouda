// The Editor's device preferences and unsaved text live in local storage, which can be missing,
// full or hold something else. Reads fall back to null and failed writes are dropped, so without
// storage these things last as long as the app.

/** The JSON value stored under `key`, or null when there's none or it can't be read. */
export function readStored(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

/** Stores `value` as JSON under `key`; null removes the key. */
export function writeStored(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Nothing to do: the value lasts as long as the app.
  }
}

/** Every stored key starting with `prefix`, or none when storage can't be read. */
export function storedKeys(prefix: string): string[] {
  try {
    return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '').filter((key) => key.startsWith(prefix))
  } catch {
    return []
  }
}
