import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { DiffItem, Guide, GuideNote } from '../src/guide/model.ts'
import { checkCoverage, checkNotes } from '../src/server/guide/checks.ts'
import { parseDiff } from '../src/server/guide/diff.ts'
import { GUIDE_SCHEMA, type GuideAnswer } from '../src/server/guide/prompt.ts'
import { parseStructuredResult, validResultSchema } from '@gouda/plugin-agents/server/result-contract.ts'

// Real `git diff --no-color --no-ext-diff -U3` output covering every kind of file change.
const CHANGE = readFileSync(new URL('./fixtures/guide-change.diff', import.meta.url), 'utf8')

describe('parseDiff', () => {
  const items = parseDiff(CHANGE)
  const byId = (id: string) => items.find((item) => item.id === id)

  it('gives every hunk and every textless file change one item, in file order', () => {
    expect(items.map((item) => item.id)).toEqual([
      'added.txt#1',
      'after.txt#1',
      'café.txt#1',
      'empty.txt#1',
      'img.png#1',
      'nonl.txt#1',
      'old.txt#1',
      'renamed.txt#1',
      'script.sh#1',
      'src.txt#1',
      'src.txt#2',
      'with space.txt#1',
    ])
  })

  it('splits a file into its hunks', () => {
    expect(byId('src.txt#1')?.patch).toBe('@@ -1,5 +1,5 @@\n 1\n-2\n+two\n 3\n 4\n 5')
    expect(byId('src.txt#2')?.patch.startsWith('@@ -25,6 +25,6 @@')).toBe(true)
  })

  it('reads added, deleted, and renamed files', () => {
    expect(byId('added.txt#1')).toMatchObject({ oldPath: null, patch: '@@ -0,0 +1 @@\n+new' })
    expect(byId('old.txt#1')).toMatchObject({ path: 'old.txt', oldPath: null, patch: '@@ -1 +0,0 @@\n-gone' })
    expect(byId('after.txt#1')).toMatchObject({ oldPath: 'before.txt', note: '' })
  })

  it('gives a change with no hunk text one item and a note', () => {
    expect(byId('img.png#1')).toMatchObject({ patch: '', note: 'Binary file added' })
    expect(byId('renamed.txt#1')).toMatchObject({ oldPath: 'moved.txt', patch: '', note: 'Renamed from moved.txt' })
    expect(byId('script.sh#1')).toMatchObject({ patch: '', note: 'Mode changed from 100644 to 100755' })
    expect(byId('empty.txt#1')).toMatchObject({ patch: '', note: 'Empty file added' })
  })

  it('reads quoted paths and paths with spaces', () => {
    expect(byId('café.txt#1')?.patch).toBe('@@ -0,0 +1 @@\n+hi')
    expect(byId('with space.txt#1')?.path).toBe('with space.txt')
    const quotedModeChange = 'diff --git "a/caf\\303\\251.sh" "b/caf\\303\\251.sh"\nold mode 100644\nnew mode 100755\n'
    expect(parseDiff(quotedModeChange)).toEqual([
      { id: 'café.sh#1', path: 'café.sh', oldPath: null, patch: '', note: 'Mode changed from 100644 to 100755' },
    ])
  })

  it('keeps "No newline at end of file" in the hunk', () => {
    expect(byId('nonl.txt#1')?.patch).toBe(
      '@@ -1 +1 @@\n-x\n\\ No newline at end of file\n+y\n\\ No newline at end of file',
    )
  })

  it('answers nothing for an empty diff', () => {
    expect(parseDiff('')).toEqual([])
  })
})

const item = (id: string): DiffItem => ({ id, path: id.split('#')[0]!, oldPath: null, patch: `@@ ${id}`, note: '' })
const items = ['a.ts#1', 'a.ts#2', 'b.ts#1', 'c.ts#1'].map(item)
const step = (title: string, hunks: string[], notes: GuideNote[] = []) => ({
  title,
  why: `Why ${title}`,
  kind: 'core' as const,
  hunks,
  notes,
})

describe('checkCoverage', () => {
  it('keeps a complete answer as the harness ordered it', () => {
    const guide = checkCoverage(
      { summary: 'S', steps: [step('One', ['b.ts#1', 'a.ts#2']), step('Two', ['a.ts#1', 'c.ts#1'])] },
      items,
    )
    expect(guide.steps.map((s) => s.items.map((i) => i.id))).toEqual([
      ['b.ts#1', 'a.ts#2'],
      ['a.ts#1', 'c.ts#1'],
    ])
    expect(guide).toMatchObject({ summary: 'S', uncovered: [], repeated: 0, unknown: 0, misplacedNotes: 0 })
    expect(guide.steps[0]).toMatchObject({ title: 'One', notes: [] })
  })

  it('puts left-out items last, in file order', () => {
    const guide = checkCoverage({ summary: '', steps: [step('One', ['b.ts#1'])] }, items)
    expect(guide.uncovered.map((i) => i.id)).toEqual(['a.ts#1', 'a.ts#2', 'c.ts#1'])
  })

  it('keeps a repeated item in its first step and counts it', () => {
    const guide = checkCoverage(
      { summary: '', steps: [step('One', ['a.ts#1', 'a.ts#1']), step('Two', ['a.ts#1', 'b.ts#1'])] },
      items,
    )
    expect(guide.steps.map((s) => s.items.map((i) => i.id))).toEqual([['a.ts#1'], ['b.ts#1']])
    expect(guide.repeated).toBe(2)
  })

  it('drops and counts unknown IDs, and drops a step left empty', () => {
    const guide = checkCoverage(
      { summary: '', steps: [step('Ghost', ['z.ts#9']), step('Real', ['a.ts#1', 'a.ts#7'])] },
      items,
    )
    expect(guide.steps.map((s) => s.title)).toEqual(['Real'])
    expect(guide.unknown).toBe(2)
  })

  it("counts the notes of a dropped step, and passes a kept step's notes on to the note check", () => {
    const on = (hunk: string): GuideNote => ({
      hunk,
      side: 'new',
      line: 1,
      text: 'x',
      tone: 'risk',
      title: 'T',
      body: 'B',
    })
    const guide = checkCoverage(
      {
        summary: '',
        steps: [step('Ghost', ['z.ts#9'], [on('z.ts#9'), on('a.ts#1')]), step('Real', ['a.ts#1'], [on('a.ts#1')])],
      },
      items,
    )
    expect(guide.misplacedNotes).toBe(2)
    expect(guide.steps[0]!.notes).toEqual([on('a.ts#1')])
  })

  it('shows every item exactly once whatever the answer', () => {
    const guide = checkCoverage(
      { summary: '', steps: [step('One', ['c.ts#1', 'x#1', 'c.ts#1']), step('Two', ['a.ts#2'])] },
      items,
    )
    const shown = [...guide.steps.flatMap((s) => s.items), ...guide.uncovered].map((i) => i.id)
    expect(shown.sort()).toEqual(items.map((i) => i.id).sort())
  })
})

const ITEMS = parseDiff(CHANGE)
const byId = (id: string) => ITEMS.find((item) => item.id === id)!

const note = (hunk: string, side: GuideNote['side'], line: number, text: string): GuideNote => ({
  hunk,
  side,
  line,
  text,
  tone: 'explain',
  title: `On ${text}`,
  body: 'Because.',
})

const guide = (...steps: { items: DiffItem[]; notes: GuideNote[] }[]): Guide => ({
  summary: '',
  steps: steps.map((step, index) => ({ title: `Step ${index}`, why: '', kind: 'core', ...step })),
  uncovered: [],
  repeated: 0,
  unknown: 0,
  misplacedNotes: 0,
})

const placed = (checked: Guide) => checked.steps.map((step) => step.notes.map((n) => `${n.hunk}:${n.side}${n.line}`))

describe('checkNotes', () => {
  it('keeps a note on the line it quotes, on either side', () => {
    const checked = checkNotes(
      guide({
        items: [byId('src.txt#1'), byId('old.txt#1')],
        notes: [
          note('src.txt#1', 'new', 2, 'two'),
          note('src.txt#1', 'old', 2, '2'),
          note('old.txt#1', 'old', 1, 'gone'),
        ],
      }),
    )
    expect(placed(checked)).toEqual([['src.txt#1:new2', 'src.txt#1:old2', 'old.txt#1:old1']])
    expect(checked.misplacedNotes).toBe(0)
  })

  it('moves a misnumbered note to the only row with its text, ignoring trailing spaces', () => {
    const checked = checkNotes(
      guide({
        items: [byId('src.txt#2')],
        notes: [note('src.txt#2', 'new', 1, 'twenty-eight  '), note('src.txt#2', 'old', 99, '28')],
      }),
    )
    expect(placed(checked)).toEqual([['src.txt#2:new28', 'src.txt#2:old28']])
  })

  it('drops a note whose quote is missing, on the wrong side, or on more than one row', () => {
    const repeats: DiffItem = { ...byId('src.txt#1'), id: 'dup.txt#1', patch: '@@ -1,3 +1,3 @@\n }\n-a\n+b\n }' }
    const checked = checkNotes(
      guide({
        items: [byId('src.txt#1'), repeats],
        notes: [
          note('src.txt#1', 'new', 2, 'three'),
          note('src.txt#1', 'new', 2, '2'),
          // An unchanged row is on the new side only.
          note('src.txt#1', 'old', 1, '1'),
          note('dup.txt#1', 'new', 9, '}'),
        ],
      }),
    )
    expect(placed(checked)).toEqual([[]])
    expect(checked.misplacedNotes).toBe(4)
  })

  it("drops a note naming a hunk of another step, and adds to the coverage check's count", () => {
    const checked = checkNotes({
      ...guide(
        { items: [byId('src.txt#1')], notes: [note('src.txt#2', 'new', 28, 'twenty-eight')] },
        { items: [byId('src.txt#2')], notes: [] },
      ),
      misplacedNotes: 2,
    })
    expect(placed(checked)).toEqual([[], []])
    expect(checked.misplacedNotes).toBe(3)
  })

  it('keeps three notes a hunk and 40 a guide, in reading order', () => {
    const items = Array.from({ length: 14 }, (_, index): DiffItem => ({
      id: `f${index}.txt#1`,
      path: `f${index}.txt`,
      oldPath: null,
      patch: '@@ -0,0 +1,4 @@\n+a\n+b\n+c\n+d',
      note: '',
    }))
    const notes = items.flatMap((item) =>
      ['a', 'b', 'c', 'd'].map((text, line) => note(item.id, 'new', line + 1, text)),
    )
    const checked = checkNotes(
      guide({ items: items.slice(0, 7), notes: notes.slice(0, 28) }, { items: items.slice(7), notes: notes.slice(28) }),
    )
    const kept = checked.steps.flatMap((step) => step.notes)
    expect(kept).toHaveLength(40)
    expect(kept.filter((n) => n.hunk === 'f0.txt#1').map((n) => n.text)).toEqual(['a', 'b', 'c'])
    expect(kept.at(-1)).toMatchObject({ hunk: 'f13.txt#1', text: 'a' })
    expect(checked.misplacedNotes).toBe(56 - 40)
  })

  it('cuts a long title or body at the last word that fits', () => {
    const long = { ...note('added.txt#1', 'new', 1, 'new'), title: `${'word '.repeat(30)}end`, body: 'x'.repeat(700) }
    const [kept] = checkNotes(guide({ items: [byId('added.txt#1')], notes: [long] })).steps[0]!.notes
    expect(kept!.title).toBe('word '.repeat(24).trimEnd())
    expect(kept!.body).toBe('x'.repeat(600))
  })
})

describe('GUIDE_SCHEMA', () => {
  it("is a schema Claude's reply is checked against, and an answer with code in its Markdown parses", () => {
    const answer: GuideAnswer = {
      summary: 'Adds `greet`.',
      steps: [{ title: 'Greeting', why: 'Uses `who`, as in {a: 1}.', kind: 'core', hunks: ['a.ts#1'], notes: [{ hunk: 'a.ts#1', side: 'new', line: 1, text: 'x', tone: 'explain', title: 'T', body: 'Runs `x()`.' }] }],
    }
    expect(validResultSchema(GUIDE_SCHEMA)).toBe(true)
    expect(parseStructuredResult(`Here it is.\n\n\`\`\`json\n${JSON.stringify(answer, null, 2)}\n\`\`\``, GUIDE_SCHEMA)).toEqual(answer)
    expect(parseStructuredResult(JSON.stringify({ ...answer, steps: [{ ...answer.steps[0], kind: 'other' }] }), GUIDE_SCHEMA)).toBeNull()
  })
})
