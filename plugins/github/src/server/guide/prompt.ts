import type { TurnMaterial } from '@gouda/plugin-agents/contract/turns.ts'
import type { DiffItem, GuideNote } from '../../guide/model.ts'

/** What Claude answers, as GUIDE_SCHEMA describes it. */
export type GuideAnswer = {
  summary: string
  steps: {
    title: string
    why: string
    kind: 'core' | 'supporting'
    hunks: string[]
    notes: GuideNote[]
  }[]
}

// Lengths and counts aren't limits here: an answer that broke one would fail whole, so the note check cuts them instead.
export const GUIDE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'steps'],
  properties: {
    summary: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'why', 'kind', 'hunks', 'notes'],
        properties: {
          title: { type: 'string' },
          why: { type: 'string' },
          kind: { type: 'string', enum: ['core', 'supporting'] },
          hunks: { type: 'array', items: { type: 'string' } },
          notes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['hunk', 'side', 'line', 'text', 'tone', 'title', 'body'],
              properties: {
                hunk: { type: 'string' },
                side: { type: 'string', enum: ['old', 'new'] },
                line: { type: 'integer' },
                text: { type: 'string' },
                tone: { type: 'string', enum: ['explain', 'attention', 'risk'] },
                title: { type: 'string' },
                body: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
}

/** Past this much hunk text, Claude gets each hunk's header line only and reads the files itself. */
export const FULL_TEXT_BYTES = 256 * 1024

/** The most of a workflow's background a guide turn reads, so it and the hunks stay a size Claude reads in one go. */
export const BACKGROUND_CHARS = 32_000

const heading = (item: DiffItem) => `### ${item.id}${item.oldPath ? ` (renamed from ${item.oldPath})` : ''}`

/**
 * The prompt and material for one guide turn over `items`, the diff from `baseSha` to HEAD. `focus` is what the person
 * asked the guide to focus on, and `background` is why the change exists, as a workflow step passes it on.
 */
export function guideTurn(
  change: { baseRef: string; baseSha: string; items: DiffItem[] },
  { focus, background }: { focus?: string; background?: string } = {},
): { prompt: string; context: TurnMaterial[] } {
  const textBytes = change.items.reduce((total, item) => total + Buffer.byteLength(item.patch, 'utf8'), 0)
  const whole = textBytes <= FULL_TEXT_BYTES
  const body = (item: DiffItem) => item.note || (whole ? item.patch : item.patch.split('\n', 1)[0])
  const prompt = [
    `Write a review guide for the pull request in this worktree: the diff from ${change.baseSha}, where it leaves ${change.baseRef}, to HEAD.`,
    'The material below lists every hunk of the change. Each one starts with a heading that gives its ID, which is its path and its position in the file.',
    ...(whole ? [] : ['The change is too large to send whole, so each hunk shows only its header line. Read the files in this worktree to see the lines.']),
    ...(background
      ? ["The material also has background from the workflow that made this change, such as the plan or an earlier step's report. Use it to understand why the change exists. Where it disagrees with the diff, trust the diff."]
      : []),
    'Arrange the hunks as steps of a path through the change, in the order a reviewer should read them. Start where the data or the request enters, and let each step build on the one before it. Put the core steps first. Put supporting steps, such as tests, docs, configuration and wiring, after them.',
    'For each step, give a short title; a "why" of two to four sentences in Markdown that explains what this part of the change does and why it is needed, for a reviewer who hasn\'t read the code yet, rather than restating what its lines say; a kind, core or supporting; the IDs of the hunks it covers, in reading order; and its notes.',
    "Leave a note only where a careful reviewer would stop: a line whose purpose isn't obvious, a decision worth questioning, or a likely bug. Don't narrate what a line says. Most hunks need no note, and a hunk takes at most three.",
    'A note names one of its own step\'s hunks; a side, new for an added or unchanged line and old for a deleted one; the line\'s number on that side; the line\'s text, quoted exactly and whole, without its +, - or space marker; a tone, explain for context, attention for a judgment call, or risk for a likely bug; a title of one sentence, at most 120 characters; and a body in Markdown, at most 600 characters. List a step\'s notes in reading order.',
    'In the summary, the whys and the note bodies, use inline code rather than fenced code blocks.',
    'Use every hunk ID exactly once, and only IDs from the list. Start with a summary of the whole change in two or three sentences.',
    "This is a read-only review. Don't change any files.",
    ...(focus ? [`The person who asked for this guide added the context below. Let it shape the order, the steps and the notes, and still use every hunk.\n\n${focus}`] : []),
  ].join('\n\n')
  return {
    prompt,
    context: [
      { label: `Hunks (${change.items.length})`, content: change.items.map((item) => `${heading(item)}\n${body(item)}`).join('\n\n') },
      ...(background ? [{ label: 'Background from the workflow', content: background.slice(0, BACKGROUND_CHARS) }] : []),
    ],
  }
}
