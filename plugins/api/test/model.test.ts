import { expect, test } from 'vitest'
import type { ApiRequestSpec } from '../src/contract.ts'
import { applyAuth, fromCurl, groupByFolder, interpolateSpec, joinUrl, referencedNames, serializeBody, splitUrl, toCurl, tokenizeShell, unresolvedNames } from '../src/model.ts'

const spec = (over: Partial<ApiRequestSpec> = {}): ApiRequestSpec => ({ method: 'GET', url: '', headers: [], bodyMode: 'none', body: '', auth: { mode: 'none' }, vars: {}, ...over })

test('a URL splits into its parameters and joins back, leaving variables unencoded', () => {
  const { base, params } = splitUrl('{{BASE}}/users?q=a%20b&tag={{TAG}}&flag')
  expect(base).toBe('{{BASE}}/users')
  expect(params).toEqual([
    { name: 'q', value: 'a b', enabled: true },
    { name: 'tag', value: '{{TAG}}', enabled: true },
    { name: 'flag', value: '', enabled: true },
  ])
  expect(joinUrl(base, [...params.slice(0, 2), { name: 'off', value: '1', enabled: false }])).toBe('{{BASE}}/users?q=a%20b&tag={{TAG}}')
})

test('each field interpolates on its own, so a value cannot reshape a form body', () => {
  const filled = interpolateSpec(
    spec({ url: '{{BASE}}/x', bodyMode: 'form', body: JSON.stringify([{ name: 'q', value: '{{Q}}', enabled: true }]), headers: [{ name: 'X-Id', value: '{{ID}}', enabled: true }] }),
    { BASE: 'http://h', Q: '"],[{"name":"evil', ID: '7' },
  )
  expect(filled.url).toBe('http://h/x')
  expect(filled.headers[0]!.value).toBe('7')
  expect(serializeBody('form', filled.body)).toBe('q=%22%5D%2C%5B%7B%22name%22%3A%22evil')
})

test('referenced names cover every field, and unresolved ones leave the body out', () => {
  const s = spec({ url: '{{A}}/x', headers: [{ name: 'H', value: '{{B}}', enabled: true }, { name: 'Off', value: '{{OFF}}', enabled: false }], bodyMode: 'json', body: '{"t":"{{C}}"}', auth: { mode: 'bearer', token: '{{D}}' } })
  expect([...referencedNames(s)].sort()).toEqual(['A', 'B', 'C', 'D'])
  expect(unresolvedNames(s, { A: '1' })).toEqual(['B', 'D'])
})

test('auth becomes a header or a query parameter', () => {
  expect(applyAuth({ mode: 'basic', username: 'ü', password: 'p' }).headers[0]!.value).toBe(`Basic ${Buffer.from('ü:p').toString('base64')}`)
  expect(applyAuth({ mode: 'apikey', key: 'k', value: 'v', placement: 'query' })).toEqual({ headers: [], queryParams: [{ name: 'k', value: 'v', enabled: true }] })
})

test('a curl command reads into a request, and a request writes out as one', () => {
  const parsed = fromCurl(`curl -X POST 'https://api.test/users?x=1' \\\n  -H 'Content-Type: application/json' -H "Authorization: Bearer t" --data-raw '{"name":"a b"}' -u me:pw -L --compressed`)
  expect(parsed).toEqual({
    method: 'POST',
    url: 'https://api.test/users?x=1',
    headers: [{ name: 'Content-Type', value: 'application/json', enabled: true }, { name: 'Authorization', value: 'Bearer t', enabled: true }],
    bodyMode: 'json',
    body: '{"name":"a b"}',
    auth: { mode: 'basic', username: 'me', password: 'pw' },
  })
  expect(fromCurl(toCurl({ ...parsed!, auth: { mode: 'none' } }))).toEqual({ ...parsed, auth: { mode: 'none' } })
  expect(fromCurl('curl -d a=1 -d b=2 http://h')).toMatchObject({ method: 'POST', bodyMode: 'form', body: JSON.stringify([{ name: 'a', value: '1', enabled: true }, { name: 'b', value: '2', enabled: true }]) })
  expect(fromCurl("curl -H 'Content-Type: text/plain' -d 'hello there' http://h")).toMatchObject({ bodyMode: 'text', body: 'hello there' })
  expect(fromCurl('curl -I http://h')).toMatchObject({ method: 'HEAD' })
  expect(fromCurl('wget http://h')).toBeNull()
  expect(fromCurl('curl -s')).toBeNull()
})

test('a curl command is split, never run', () => {
  expect(tokenizeShell(`curl "$(rm -rf /)" 'a b' c\\ d`)).toEqual(['curl', '$(rm -rf /)', 'a b', 'c d'])
})

test('toCurl adds the content type a body mode implies, unless a header sets one', () => {
  expect(toCurl(spec({ method: 'POST', url: 'http://h', bodyMode: 'json', body: '{}' }))).toBe("curl -X POST http://h \\\n  -H 'Content-Type: application/json' \\\n  --data-raw '{}'")
})

test('requests group by folder, the top level first', () => {
  const groups = groupByFolder([{ folder: 'b', name: 'z' }, { folder: '', name: 'y' }, { folder: 'a', name: 'x' }, { folder: 'b', name: 'a' }])
  expect(groups.map((g) => [g.folder, g.requests.map((r) => r.name)])).toEqual([['', ['y']], ['a', ['x']], ['b', ['a', 'z']]])
})
