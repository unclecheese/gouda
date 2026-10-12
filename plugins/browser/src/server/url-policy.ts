// Where Claude's browser may go. Loopback and origins the session holds open freely, any other http(s) origin
// needs the user's say-so, and every other scheme is refused. Hosts come from the WHATWG parser, as Chrome reads
// them, so `http://127.0.0.1@evil.com` is evil.com.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

export type UrlVerdict =
  | { kind: 'free'; url: string; origin: string }
  | { kind: 'ask'; url: string; origin: string }
  | { kind: 'refused'; reason: string }

/** What opening `url` takes, given the origins the session may open on top of loopback. */
export function urlVerdict(url: string, allowed: Iterable<string>): UrlVerdict {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { kind: 'refused', reason: `${url} isn't a URL. Give a whole http or https address, or a path on the dev server.` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { kind: 'refused', reason: `Claude's browser only opens http and https addresses, not ${parsed.protocol}` }
  }
  const { origin } = parsed
  const free = LOOPBACK.has(parsed.hostname) || [...allowed].includes(origin)
  return { kind: free ? 'free' : 'ask', url: parsed.href, origin }
}

/** Whether `url` is an http or https address on this machine, which every session opens freely. */
export const isLoopback = (url: string): boolean => urlVerdict(url, []).kind === 'free'

/** The origin of `url`, or null when it has none worth allowing. */
export function originOf(url: string | null): string | null {
  if (!url) return null
  try {
    const { origin } = new URL(url)
    return origin === 'null' ? null : origin
  } catch {
    return null
  }
}
