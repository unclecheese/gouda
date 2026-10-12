// Synthetic Rollbar data: the field names and shapes Rollbar sends, with no real token, person, address or request.
import type { StubProject } from './stub-rollbar.ts'

type Raw = Record<string, unknown>

export const TOKEN = 'rb_read_web'

export const ITEM: Raw = {
  id: 9001,
  counter: 142,
  title: 'TypeError: token is null',
  level: 40,
  environment: 'production',
  status: 'active',
  total_occurrences: 1234,
  first_occurrence_timestamp: 1_790_000_000,
  last_occurrence_timestamp: 1_791_000_000,
  framework: 'node',
  assigned_user_id: null,
  resolved_in_version: null,
}

/** An item with most fields missing, a level in words and timestamps in milliseconds. */
export const SPARSE_ITEM: Raw = { id: 9002, counter: 7, title: 'Disk almost full', level: 'Warning', last_occurrence_timestamp: 1_790_500_000_000 }

/** The newest occurrence of `ITEM`, carrying what must never be kept: headers, cookies, a body, custom data and an email. */
export const TRACE_INSTANCE: Raw = {
  id: 555,
  item_id: 9001,
  timestamp: 1_791_000_000,
  data: {
    uuid: 'aaaa-bbbb',
    timestamp: 1_791_000_000,
    context: 'auth#login',
    environment: 'production',
    code_version: 'aabbcc1',
    platform: 'linux',
    language: 'javascript',
    framework: 'node',
    server: { host: 'api-2', branch: 'main', root: '/srv/app', argv: ['SECRET-ARGV'] },
    person: { id: 'user-123', username: 'jo', email: 'jo@example.test' },
    request: {
      method: 'POST',
      url: 'https://app.example.test/api/login',
      headers: { authorization: 'Bearer SECRET-HEADER', cookie: 'session=SECRET-COOKIE' },
      cookies: { session: 'SECRET-COOKIE' },
      body: '{"password":"SECRET-BODY"}',
      POST: { password: 'SECRET-BODY' },
      user_ip: '203.0.113.9',
    },
    custom: { note: 'SECRET-CUSTOM' },
    body: {
      trace: {
        exception: { class: 'TypeError', message: 'token is null' },
        frames: [
          { filename: 'node_modules/express/lib/router.js', lineno: 280, method: 'handle', in_app: false },
          { filename: 'src/api/login.ts', lineno: 31, colno: 5, method: 'login', in_app: true },
          { filename: 'src/auth/session.ts', lineno: 84, colno: 12, method: 'readSession', code: 'return s.token', in_app: true, context: { pre: ['a', 'b'], post: ['c', 'd'] } },
        ],
      },
    },
  },
}

/** An older occurrence of `ITEM`. */
export const OLDER_INSTANCE: Raw = {
  id: 554,
  item_id: 9001,
  timestamp: 1_790_900_000,
  data: {
    environment: 'staging',
    code_version: 'aabbcc0',
    person: { id: 'user-9', username: 'sam', email: 'sam@example.test' },
    request: { method: 'GET', url: 'https://app.example.test/login', headers: { cookie: 'SECRET-COOKIE' } },
    body: { trace: { exception: { class: 'TypeError', message: 'token is undefined' }, frames: [{ filename: 'src/auth/session.ts', lineno: 80, method: 'readSession', in_app: true }] } },
  },
}

export const MESSAGE_INSTANCE: Raw = { id: 600, item_id: 9002, timestamp: 1_790_500_000, data: { body: { message: { body: 'disk almost full', extra: 'SECRET-EXTRA' } } } }

export const CRASH_INSTANCE: Raw = { id: 601, item_id: 9002, data: { body: { crash_report: { raw: 'SECRET-CRASH' } } } }

const long = (bytes: number, char = 'x') => char.repeat(bytes)

/**
 * An occurrence over every cap: 12 chained traces of 30 frames, each frame with 10 lines of code either side,
 * strings past 8 KiB with control characters in them, and the headers and cookies that must go.
 */
export const OVER_CAPS_INSTANCE: Raw = {
  id: 700,
  item_id: 9003,
  timestamp: 1_791_100_000,
  data: {
    context: `ctx\u0000\u0007${long(9000)}`,
    environment: 'production',
    request: { method: 'GET', url: `https://app.example.test/${long(9000)}`, headers: { cookie: 'SECRET-COOKIE' }, cookies: { a: 'SECRET-COOKIE' } },
    person: { username: 'jo', email: 'jo@example.test' },
    body: {
      trace_chain: Array.from({ length: 12 }, (_, t) => ({
        exception: { class: `Error${t}`, message: `boom\u0001${long(9000)}` },
        frames: Array.from({ length: 30 }, (_, f) => ({
          filename: `src/file${t}-${f}.ts`,
          lineno: 100,
          method: `fn${f}`,
          code: long(300, 'c'),
          in_app: true,
          context: { pre: Array.from({ length: 10 }, () => long(300, 'p')), post: Array.from({ length: 10 }, () => long(300, 'q')) },
        })),
      })),
    },
  },
}

export const OVER_CAPS_ITEM: Raw = { id: 9003, counter: 300, title: `Error0: boom ${long(9000)}`, level: 50, environment: 'production', total_occurrences: 1 }

/** The `web` project, with `ITEM` and `SPARSE_ITEM` active. */
export const webProject = (): StubProject => structuredClone({
  project: { id: 77, name: 'web' },
  items: [ITEM, SPARSE_ITEM],
  instances: { 9001: [TRACE_INSTANCE, OLDER_INSTANCE], 9002: [MESSAGE_INSTANCE, CRASH_INSTANCE] },
})
