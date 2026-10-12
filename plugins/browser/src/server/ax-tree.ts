// CDP accessibility payloads as a compact tree with per-snapshot refs (e1, e2, …), which Claude names back
// to click or type rather than a selector.

export type AxNode = {
  /** Present when the node is actionable: backed by a DOM node, and named or meaningful. */
  ref?: string
  role: string
  name?: string
  value?: string
  children?: AxNode[]
}

/** The slice of a node from CDP's `Accessibility.getFullAXTree` the tree reads. */
export type CdpAxNode = {
  nodeId: string
  ignored?: boolean
  role?: { value?: string }
  name?: { value?: string }
  value?: { value?: string }
  childIds?: string[]
  parentId?: string
  backendDOMNodeId?: number
}

/** What a ref points at: the DOM node to act on, and how the transcript names it. */
export type AxRef = { backendNodeId: number; role: string; name?: string }

export type AxSnapshot = { tree: AxNode[]; refs: Map<string, AxRef> }

const STRUCTURAL_ROLES = new Set(['generic', 'none', 'InlineTextBox', 'LineBreak', 'StaticText'])

/**
 * The flat CDP list as a tree. Ignored nodes and anonymous structure are flattened, their children promoted,
 * so the snapshot stays small. Refs number in pre-order, the reading order.
 */
export function buildAxTree(nodes: CdpAxNode[]): AxSnapshot {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]))
  const hasParent = new Set<string>()
  for (const n of nodes) for (const c of n.childIds ?? []) hasParent.add(c)
  const roots = nodes.filter((n) => !n.parentId && !hasParent.has(n.nodeId))

  const refs = new Map<string, AxRef>()
  let counter = 0

  const visitChildren = (node: CdpAxNode): AxNode[] =>
    (node.childIds ?? []).flatMap((id) => {
      const child = byId.get(id)
      return child ? visit(child) : []
    })

  const visit = (node: CdpAxNode): AxNode[] => {
    const role = node.role?.value ?? 'unknown'
    const name = node.name?.value || undefined
    const value = node.value?.value != null && node.value.value !== '' ? String(node.value.value) : undefined
    if (node.ignored || (STRUCTURAL_ROLES.has(role) && !name && !value)) return visitChildren(node)
    const out: AxNode = { role, ...(name ? { name } : {}), ...(value ? { value } : {}) }
    if (node.backendDOMNodeId != null && (name || value || !STRUCTURAL_ROLES.has(role))) {
      out.ref = `e${++counter}`
      refs.set(out.ref, { backendNodeId: node.backendDOMNodeId, role, ...(name ? { name } : {}) })
    }
    const children = visitChildren(node)
    if (children.length) out.children = children
    return [out]
  }

  return { tree: roots.flatMap(visit), refs }
}

/** A ref from the last snapshot; any other is stale by definition. */
export function resolveRef(snapshot: AxSnapshot | null, ref: string): AxRef {
  const found = snapshot?.refs.get(ref)
  if (!found) throw new Error(`Stale or unknown ref '${ref}'. Take a new browser_snapshot first.`)
  return found
}

/** The tree as compact indented text, such as `- button "Sign in" [e3]`. */
export function renderAxTree(tree: AxNode[], depth = 0): string {
  const lines: string[] = []
  for (const node of tree) {
    const parts = [node.role, node.name ? JSON.stringify(node.name) : null, node.value ? `value=${JSON.stringify(node.value)}` : null, node.ref ? `[${node.ref}]` : null]
    lines.push(`${'  '.repeat(depth)}- ${parts.filter(Boolean).join(' ')}`)
    if (node.children) lines.push(renderAxTree(node.children, depth + 1))
  }
  return lines.join('\n')
}

/** `text` cut at the last whole line within `limit` characters, saying so when it's cut. */
export function capSnapshot(text: string, limit: number): string {
  if (text.length <= limit) return text
  const cut = text.slice(0, limit)
  const kept = cut.slice(0, Math.max(0, cut.lastIndexOf('\n')))
  const dropped = text.slice(kept.length).split('\n').filter(Boolean).length
  return `${kept}\n… snapshot cut at ${Math.round(limit / 1000)} KB, ${dropped} more lines not shown.`
}
