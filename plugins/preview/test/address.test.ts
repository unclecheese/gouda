import { expect, test } from 'vitest'
import { addressUrl } from '../src/client/address.ts'

test('a bare address on this machine or with a port gets http, and any other gets https', () => {
  expect(addressUrl('localhost:3000')).toBe('http://localhost:3000/')
  expect(addressUrl('localhost')).toBe('http://localhost/')
  expect(addressUrl('127.0.0.1:5173/app?x=1')).toBe('http://127.0.0.1:5173/app?x=1')
  expect(addressUrl('[::1]:8080')).toBe('http://[::1]:8080/')
  expect(addressUrl('app.localhost')).toBe('http://app.localhost/')
  expect(addressUrl('192.168.1.10:3000')).toBe('http://192.168.1.10:3000/')
  expect(addressUrl('example.com')).toBe('https://example.com/')
  expect(addressUrl('  example.com/docs  ')).toBe('https://example.com/docs')
})

test('an address with its own scheme keeps it', () => {
  expect(addressUrl('http://example.com')).toBe('http://example.com/')
  expect(addressUrl('HTTPS://Example.com/a')).toBe('https://example.com/a')
})

test('an address Gouda won’t preview means nothing', () => {
  for (const typed of ['', '   ', 'two words', '/just/a/path', 'file:///etc/passwd', 'javascript:alert(1)', 'mailto:me@example.com', 'https://user:pass@example.com', 'https://user@example.com']) {
    expect(addressUrl(typed), typed).toBeNull()
  }
})
