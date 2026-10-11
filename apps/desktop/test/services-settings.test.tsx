import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test } from 'vitest'
import type { SourceConnection, SourceProviderInfo } from '@gouda/plugin-sources/contract.ts'
import { ServicesSettings } from '@gouda/plugin-sources/client/ServicesSettings.tsx'
import { ApiError } from '../src/api/client.ts'
import { fakeApi } from './fake-api.ts'

afterEach(cleanup)

const LINEAR: SourceProviderInfo = {
  id: 'linear',
  label: 'Linear',
  fields: [{ id: 'key', label: 'Personal API key', placeholder: 'lin_api_…', secret: true }],
  hint: 'Linear → Settings → Security & access → Personal API keys. You can connect more than one workspace.',
}

const acme: SourceConnection = { id: 'c1', provider: 'linear', label: 'Linear · Acme', account: 'Ada Lovelace', status: 'connected', createdAt: 1 }

const mount = (routes: Record<string, unknown> = {}) => {
  const fake = fakeApi({ '/v1/sources/providers': [LINEAR], '/v1/sources/connections': [], ...routes })
  render(() => <ServicesSettings api={fake.api} onError={(e) => { throw e }} />)
  return fake
}

const typeKey = (key: string) => fireEvent.input(screen.getByPlaceholderText('lin_api_…'), { target: { value: key } })

test('adding Linear opens a key form with where to find it, and a checked key becomes a row', async () => {
  const fake = mount({ 'POST /v1/sources/connections': acme })
  fireEvent.click(await screen.findByText('Add Linear'))
  expect(screen.getByText(LINEAR.hint)).toBeTruthy()
  expect(screen.getByPlaceholderText('lin_api_…').getAttribute('type')).toBe('password')
  typeKey('lin_api_acme')
  fireEvent.click(screen.getByText('Connect'))
  expect(await screen.findByText('Linear · Acme')).toBeTruthy()
  expect(screen.getByText('Ada Lovelace')).toBeTruthy()
  expect(screen.queryByPlaceholderText('lin_api_…')).toBeNull()
  expect(fake.calls).toContainEqual({ method: 'POST', path: '/v1/sources/connections', body: { provider: 'linear', fields: { key: 'lin_api_acme' } } })
})

test('a key Linear turns down keeps the form open with the reason', async () => {
  mount({ 'POST /v1/sources/connections': new ApiError(401, 'needs_auth', 'Linear turned down this key.') })
  fireEvent.click(await screen.findByText('Add Linear'))
  typeKey('lin_api_wrong')
  fireEvent.click(screen.getByText('Connect'))
  expect(await screen.findByText('Linear turned down this key.')).toBeTruthy()
  expect(screen.getByPlaceholderText('lin_api_…')).toBeTruthy()
  expect(screen.queryByText('Linear · Acme')).toBeNull()
})

test('a connection whose key stopped working says so and offers a new key', async () => {
  const fake = mount({ '/v1/sources/connections': [{ ...acme, status: 'needs-auth' }], 'PUT /v1/sources/connections/c1': acme })
  expect(await screen.findByText('Needs a new key')).toBeTruthy()
  expect(screen.getByText('Linear turned down this key. Replace it to reconnect.')).toBeTruthy()
  fireEvent.click(screen.getByText('Replace key'))
  typeKey('lin_api_fresh')
  fireEvent.click(screen.getByText('Save key'))
  await waitFor(() => expect(screen.queryByText('Needs a new key')).toBeNull())
  expect(screen.queryByPlaceholderText('lin_api_…')).toBeNull()
  expect(fake.calls).toContainEqual({ method: 'PUT', path: '/v1/sources/connections/c1', body: { fields: { key: 'lin_api_fresh' } } })
})

test('testing a key says whether it works, and a failed test shows the connection marked', async () => {
  const fake = mount({ '/v1/sources/connections': [acme], 'POST /v1/sources/connections/c1/test': acme })
  fireEvent.click(await screen.findByText('Test'))
  expect(await screen.findByText('The key works.')).toBeTruthy()

  fake.routes['POST /v1/sources/connections/c1/test'] = new ApiError(401, 'needs_auth', 'Linear turned down this key.')
  fake.routes['/v1/sources/connections'] = [{ ...acme, status: 'needs-auth' }]
  fireEvent.click(screen.getByText('Test'))
  expect(await screen.findByText('Linear turned down this key.')).toBeTruthy()
  expect(await screen.findByText('Needs a new key')).toBeTruthy()
})

test('a connection marked elsewhere updates in place', async () => {
  const fake = mount({ '/v1/sources/connections': [acme] })
  await screen.findByText('Linear · Acme')
  fake.emit('sources:connections', [{ ...acme, status: 'needs-auth' }])
  expect(await screen.findByText('Needs a new key')).toBeTruthy()
})

test('several workspaces list side by side, and disconnecting asks first and drops only that one', async () => {
  const globex: SourceConnection = { ...acme, id: 'c2', label: 'Linear · Globex' }
  const fake = mount({ '/v1/sources/connections': [acme, globex] })
  await screen.findByText('Linear · Globex')
  fireEvent.click(screen.getAllByText('Disconnect')[0]!)
  expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByText('Disconnect?'))
  await waitFor(() => expect(screen.queryByText('Linear · Acme')).toBeNull())
  expect(screen.getByText('Linear · Globex')).toBeTruthy()
  expect(fake.calls).toContainEqual({ method: 'DELETE', path: '/v1/sources/connections/c1' })
})

test('with nothing connected it says what connecting is for', async () => {
  mount()
  expect(await screen.findByText('Connect a service to work from its issues and errors.')).toBeTruthy()
})
