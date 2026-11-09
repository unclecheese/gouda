import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

// Colours are the app's tokens, so an alternate theme restyles the editor without a reconfigure.
const chrome = EditorView.theme(
  {
    '&': { height: '100%', color: 'var(--ink)', backgroundColor: 'var(--surface)', fontSize: '12px' },
    '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.6' },
    '.cm-content': { caretColor: 'var(--accent)' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
    // The selection layer sits under the text, so an opaque active line would hide a selection
    // inside one line. The base theme spells out the focused selector in full, and only the same
    // shape outranks it.
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: 'var(--surface-high)' },
    '.cm-selectionBackground': { backgroundColor: 'var(--surface-high)' },
    '.cm-selectionMatch': { backgroundColor: 'var(--accent-soft)' },
    '.cm-activeLine': { backgroundColor: 'var(--surface-low)' },
    '&:has(.cm-selectionBackground) .cm-activeLine': { backgroundColor: 'transparent' },
    '.cm-gutters': { backgroundColor: 'var(--surface)', color: 'var(--faint)', borderRight: '1px solid var(--stroke-soft)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--surface-low)', color: 'var(--muted)' },
    '.cm-foldPlaceholder': { backgroundColor: 'var(--surface-high)', border: '1px solid var(--stroke)', color: 'var(--muted)' },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--surface-high)', outline: '1px solid var(--stroke)' },
    '.cm-searchMatch': { backgroundColor: 'var(--warn-soft)', outline: '1px solid var(--warn-border)' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--accent-soft)', outline: '1px solid var(--accent)' },
    '.cm-panels': { backgroundColor: 'var(--surface-low)', color: 'var(--ink)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--stroke-soft)' },
    '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--stroke-soft)' },
    '.cm-textfield': { backgroundColor: 'var(--surface)', border: '1px solid var(--stroke)', borderRadius: '6px', color: 'var(--ink)' },
    '.cm-button': { backgroundImage: 'none', backgroundColor: 'var(--surface-high)', border: '1px solid var(--stroke)', borderRadius: '6px', color: 'var(--ink)' },
    '.cm-tooltip': { backgroundColor: 'var(--surface-low)', color: 'var(--ink)', border: '1px solid var(--stroke)', borderRadius: '8px', boxShadow: 'var(--menu-shadow)' },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--surface-high)', color: 'var(--ink-strong)' },
  },
  { dark: true },
)

// Plain identifiers and punctuation keep the text colour, so code doesn't turn into a rainbow.
export const codeSyntax = HighlightStyle.define([
  { tag: t.comment, color: 'var(--faint)', fontStyle: 'italic' },
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword, t.modifier], color: 'var(--accent)' },
  { tag: [t.string, t.special(t.string), t.regexp, t.character, t.escape, t.inserted], color: 'var(--good)' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.constant(t.name), t.standard(t.name), t.attributeName], color: 'var(--warn-ink)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.className, t.typeName, t.namespace, t.macroName], color: 'var(--ink-strong)' },
  { tag: [t.propertyName, t.labelName, t.self], color: 'var(--ink-2)' },
  { tag: [t.tagName, t.angleBracket], color: 'var(--accent)' },
  { tag: [t.deleted, t.invalid], color: 'var(--bad)' },
  { tag: [t.processingInstruction, t.meta, t.annotation], color: 'var(--muted)' },
  { tag: t.heading, color: 'var(--ink-strong)', fontWeight: '700' },
  { tag: [t.link, t.url], color: 'var(--accent)' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
])

/** The editor's look, drawn from the DESIGN.md tokens. */
export const codeTheme: Extension = [chrome, syntaxHighlighting(codeSyntax)]
