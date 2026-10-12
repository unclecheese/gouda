import { expect, test } from 'vitest'
import { buildAxTree, capSnapshot, renderAxTree, resolveRef, type CdpAxNode } from '../src/server/ax-tree.ts'

const LOGIN: CdpAxNode[] = [
  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Login' }, childIds: ['2'], backendDOMNodeId: 1 },
  { nodeId: '2', parentId: '1', role: { value: 'generic' }, childIds: ['3', '6'], backendDOMNodeId: 2 },
  { nodeId: '3', parentId: '2', role: { value: 'form' }, name: { value: 'login form' }, childIds: ['4', '5'], backendDOMNodeId: 3 },
  { nodeId: '4', parentId: '3', role: { value: 'textbox' }, name: { value: 'Email' }, value: { value: '' }, backendDOMNodeId: 4 },
  { nodeId: '5', parentId: '3', role: { value: 'button' }, name: { value: 'Sign in' }, backendDOMNodeId: 5 },
  { nodeId: '6', parentId: '2', role: { value: 'generic' }, ignored: true, childIds: ['7'], backendDOMNodeId: 6 },
  { nodeId: '7', parentId: '6', role: { value: 'StaticText' }, name: { value: 'Forgot password?' }, backendDOMNodeId: 7 },
]

test('anonymous and ignored structure is flattened, and actionable nodes get refs in reading order', () => {
  const snapshot = buildAxTree(LOGIN)
  expect(snapshot.tree).toEqual([
    {
      ref: 'e1',
      role: 'RootWebArea',
      name: 'Login',
      children: [
        { ref: 'e2', role: 'form', name: 'login form', children: [{ ref: 'e3', role: 'textbox', name: 'Email' }, { ref: 'e4', role: 'button', name: 'Sign in' }] },
        { ref: 'e5', role: 'StaticText', name: 'Forgot password?' },
      ],
    },
  ])
  expect(snapshot.refs.get('e3')).toEqual({ backendNodeId: 4, role: 'textbox', name: 'Email' })
})

test('the tree renders as compact indented text', () => {
  const text = renderAxTree(buildAxTree(LOGIN).tree)
  expect(text.split('\n')).toEqual([
    '- RootWebArea "Login" [e1]',
    '  - form "login form" [e2]',
    '    - textbox "Email" [e3]',
    '    - button "Sign in" [e4]',
    '  - StaticText "Forgot password?" [e5]',
  ])
})

test('a value shows beside the name', () => {
  const nodes: CdpAxNode[] = [{ nodeId: '1', role: { value: 'textbox' }, name: { value: 'Email' }, value: { value: 'a@b.test' }, backendDOMNodeId: 9 }]
  expect(renderAxTree(buildAxTree(nodes).tree)).toBe('- textbox "Email" value="a@b.test" [e1]')
})

test('a ref resolves only from the last snapshot', () => {
  const snapshot = buildAxTree(LOGIN)
  expect(resolveRef(snapshot, 'e4')).toEqual({ backendNodeId: 5, role: 'button', name: 'Sign in' })
  expect(() => resolveRef(snapshot, 'e99')).toThrow("Stale or unknown ref 'e99'. Take a new browser_snapshot first.")
  expect(() => resolveRef(null, 'e1')).toThrow("Stale or unknown ref 'e1'. Take a new browser_snapshot first.")
})

test('a long snapshot is cut at a whole line and says so', () => {
  const text = Array.from({ length: 100 }, (_, i) => `- link "Item ${i}" [e${i + 1}]`).join('\n')
  const capped = capSnapshot(text, 1_000)
  expect(capped.length).toBeLessThan(1_100)
  const lines = capped.split('\n')
  expect(lines.at(-2)).toMatch(/^- link "Item \d+" \[e\d+\]$/)
  expect(lines.at(-1)).toMatch(/^… snapshot cut at 1 KB, \d+ more lines not shown\.$/)
  expect(capSnapshot('- button "Go" [e1]', 1_000)).toBe('- button "Go" [e1]')
})
