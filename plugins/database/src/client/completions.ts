import { autocompletion, startCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { Prec, type Extension } from '@codemirror/state'
import { keymap } from '@codemirror/view'
import { MAX_COMPLETIONS, type DatabaseCompletion, type DatabaseCompletionRequest, type DatabaseCompletions } from '../contract.ts'

const TYPE: Record<DatabaseCompletion['kind'], string> = { column: 'property', table: 'class', keyword: 'keyword' }

/** Keeps the service's order, which leads with the likeliest names, where CodeMirror would sort equal matches by label. */
const boost = (index: number): number => Math.max(-99, 99 - index)

const NAME = /[\w$]*/

/**
 * The SQL editor's only completions, from the service's `completions` route: asked for while a name
 * is being typed, straight after a `.`, and on ⌘Space. A failed request just offers nothing.
 */
export function sqlCompletions(request: (body: DatabaseCompletionRequest) => Promise<DatabaseCompletions>): Extension {
  const source = async (context: CompletionContext): Promise<CompletionResult | null> => {
    const name = context.matchBefore(NAME) ?? { from: context.pos, to: context.pos }
    const afterDot = context.state.sliceDoc(name.from - 1, name.from) === '.'
    if (!context.explicit && !afterDot && name.from === name.to) return null
    const line = context.state.doc.lineAt(context.pos)
    let items: DatabaseCompletion[]
    try {
      ;({ items } = await request({ text: context.state.sliceDoc(), position: { line: line.number, column: context.pos - line.from + 1 } }))
    } catch {
      return null
    }
    if (context.aborted) return null
    const options = items.slice(0, MAX_COMPLETIONS).map((item, index): Completion => ({
      label: item.label,
      type: TYPE[item.kind],
      boost: boost(index),
      ...(item.detail ? { detail: item.detail } : {}),
    }))
    return { from: name.from, options, validFor: /^[\w$]*$/ }
  }
  return [autocompletion({ override: [source] }), Prec.high(keymap.of([{ key: 'Mod-Space', run: startCompletion }]))]
}
