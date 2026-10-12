import { expect, test } from 'vitest'
import { originOf, urlVerdict } from '../src/server/url-policy.ts'

test('loopback opens freely on any port', () => {
  for (const url of ['http://localhost:5173/login', 'http://127.0.0.1:3000', 'https://localhost', 'http://[::1]:8080/x', 'http://LOCALHOST:1/', 'http://2130706433:4000/']) {
    expect(urlVerdict(url, []), url).toMatchObject({ kind: 'free' })
  }
})

test('other hosts ask by origin, unless the session holds that origin', () => {
  expect(urlVerdict('https://example.com/a?b=1', [])).toEqual({ kind: 'ask', url: 'https://example.com/a?b=1', origin: 'https://example.com' })
  expect(urlVerdict('https://example.com/other', ['https://example.com'])).toMatchObject({ kind: 'free', origin: 'https://example.com' })
  expect(urlVerdict('http://example.com/', ['https://example.com'])).toMatchObject({ kind: 'ask' })
  expect(urlVerdict('https://example.com:8443/', ['https://example.com'])).toMatchObject({ kind: 'ask', origin: 'https://example.com:8443' })
  expect(urlVerdict('http://myapp.test:4000/x', ['http://myapp.test:4000'])).toMatchObject({ kind: 'free' })
})

test('addresses that only look local ask', () => {
  for (const url of ['http://0.0.0.0:3000/', 'http://localhost.evil.com/', 'http://127.0.0.1.nip.io/', 'http://[::ffff:127.0.0.1]/', 'http://192.168.1.10:3000/']) {
    expect(urlVerdict(url, []), url).toMatchObject({ kind: 'ask' })
  }
})

test('userinfo and backslashes can’t pass another host off as loopback', () => {
  expect(urlVerdict('http://127.0.0.1@evil.com/', [])).toMatchObject({ kind: 'ask', origin: 'http://evil.com' })
  expect(urlVerdict('http://localhost:3000@evil.com:3000/', [])).toMatchObject({ kind: 'ask', origin: 'http://evil.com:3000' })
  expect(urlVerdict('http://evil.com\\@127.0.0.1/', [])).toMatchObject({ kind: 'ask', origin: 'http://evil.com' })
  expect(urlVerdict('http://user:pass@localhost:3000/', [])).toMatchObject({ kind: 'free', origin: 'http://localhost:3000' })
})

test('other schemes and non-URLs are refused', () => {
  for (const url of ['file:///etc/passwd', 'chrome://settings', 'data:text/html,hi', 'javascript:alert(1)', 'about:blank', 'ftp://localhost/']) {
    expect(urlVerdict(url, []), url).toMatchObject({ kind: 'refused', reason: expect.stringContaining('only opens http and https') })
  }
  expect(urlVerdict('/settings', [])).toMatchObject({ kind: 'refused', reason: expect.stringContaining("isn't a URL") })
})

test('an origin is read from a URL, or null', () => {
  expect(originOf('http://127.0.0.1:4000/app')).toBe('http://127.0.0.1:4000')
  expect(originOf(null)).toBeNull()
  expect(originOf('nope')).toBeNull()
  expect(originOf('data:text/html,x')).toBeNull()
})
