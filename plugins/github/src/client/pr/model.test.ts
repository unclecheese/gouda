import { describe, expect, it } from 'vitest'
import type { PullDetail, Thread } from '../../contract.ts'
import { splitJobLog, stripTimestamps, actionFailure, checksState, checksSummary, checkStatusWord, conversationEntries, hasRenderableBody, mergeReason, reviewAction, reviewDecision } from './model.ts'

const baseDetail = (overrides: Partial<PullDetail> = {}): PullDetail => ({
  pull: null, labels: [], reviews: [], requestedReviewers: [], requestedTeams: [], comments: [], commits: [], checks: [], threads: [], ...overrides,
})

const thread = (id: string): Thread => ({
  threadId: id, path: 'src/app.ts', line: 2, side: 'RIGHT', resolved: false,
  comments: [{ id: `${id}:c1`, databaseId: 1, author: 'octo', body: '<p>note</p>', createdAt: 30 }],
})

describe('reviewDecision', () => {
  const review = (author: string, state: string, submittedAt: number) => ({ id: `${author}-${submittedAt}`, author, state, body: null, submittedAt })

  it("counts each author's latest verdict, and a change request outweighs approvals", () => {
    expect(reviewDecision([review('ada', 'APPROVED', 1), review('grace', 'CHANGES_REQUESTED', 2)])).toEqual({ state: 'changes-requested', reviewers: ['grace'] })
  })

  it("lets a later approval replace the same author's change request, and ignores plain comments", () => {
    expect(reviewDecision([review('grace', 'CHANGES_REQUESTED', 1), review('grace', 'APPROVED', 3), review('ada', 'COMMENTED', 4)])).toEqual({ state: 'approved', reviewers: ['grace'] })
  })

  it('reads the reviews in time order, whatever order they arrive in', () => {
    expect(reviewDecision([review('grace', 'APPROVED', 5), review('grace', 'CHANGES_REQUESTED', 1)]).state).toBe('approved')
  })

  it('drops a dismissed review and says when nobody has decided', () => {
    expect(reviewDecision([review('grace', 'CHANGES_REQUESTED', 1), review('grace', 'DISMISSED', 2)])).toEqual({ state: 'none', reviewers: [] })
    expect(reviewDecision([])).toEqual({ state: 'none', reviewers: [] })
  })
})

describe('checks', () => {
  it('roll up to one dot, mixed when failures and running checks meet', () => {
    expect(checksState([{ status: 'SUCCESS' }, { status: 'SKIPPED' }])).toBe('success')
    expect(checksState([{ status: 'SUCCESS' }, { status: 'TIMED_OUT' }])).toBe('failure')
    expect(checksState([{ status: 'QUEUED' }, { status: 'SUCCESS' }])).toBe('pending')
    expect(checksState([{ status: 'FAILURE' }, { status: 'IN_PROGRESS' }])).toBe('mixed')
  })

  it('name each status in a word', () => {
    expect(checkStatusWord('SUCCESS')).toBe('Passed')
    expect(checkStatusWord('FAILURE')).toBe('Failed')
    expect(checkStatusWord('IN_PROGRESS')).toBe('Running')
    expect(checkStatusWord('TIMED_OUT')).toBe('Timed out')
    expect(checkStatusWord('ACTION_REQUIRED')).toBe('Needs action')
    expect(checkStatusWord('expected')).toBe('Waiting')
    expect(checkStatusWord(null)).toBe('Waiting')
    expect(checkStatusWord('SOMETHING_NEW')).toBe('Something new')
  })

  it('sum up as failing, then needing action, then running, then passed', () => {
    expect(checksSummary([])).toBe('No checks')
    expect(checksSummary([{ status: 'SUCCESS' }, { status: 'SKIPPED' }, { status: 'NEUTRAL' }])).toBe('All checks passed')
    expect(checksSummary([{ status: 'SUCCESS' }, { status: 'FAILURE' }, { status: 'IN_PROGRESS' }])).toBe('1 check failing')
    expect(checksSummary([{ status: 'ACTION_REQUIRED' }, { status: 'QUEUED' }])).toBe('1 check needs action')
    expect(checksSummary([{ status: 'QUEUED' }, { status: null }, { status: 'SUCCESS' }])).toBe('2 checks running')
  })
})

describe('a failed action', () => {
  const coded = (code: string, message = code) => Object.assign(new Error(message), { code })

  it('reads as a sentence for each code, and keeps the code', () => {
    expect(actionFailure(coded('head_moved'))).toEqual({ text: 'New commits arrived since you looked. Review them, then merge.', code: 'head_moved' })
    expect(actionFailure(coded('not_mergeable')).text).toBe("GitHub won't merge this pull request yet. Check its reviews and checks.")
    expect(actionFailure(coded('reauth')).text).toBe("GitHub turned down Gouda's sign-in. Reconnect GitHub.")
    expect(actionFailure(coded('rate_limited')).text).toBe('GitHub is limiting requests. Try again in a minute.')
    expect(actionFailure(coded('head_sha_unknown')).text).toContain("hasn't finished loading")
    expect(actionFailure(coded('sso')).text).toContain('single sign-on')
    expect(actionFailure(coded('something_new')).text).toBe("GitHub didn't accept that. Try again.")
  })

  it("keeps GitHub's own words", () => {
    expect(actionFailure(coded('not_mergeable', 'At least 1 approving review is required.')).text).toBe('At least 1 approving review is required.')
    expect(actionFailure(new Error('409')).text).toBe("GitHub didn't accept that. Try again.")
  })
})

describe('the conversation', () => {
  it('leaves out empty comment-only reviews', () => {
    expect(reviewAction('CHANGES_REQUESTED')).toBe('requested changes')
    expect(reviewAction('CUSTOM_STATE')).toBe('custom state')
    expect(hasRenderableBody('<p>&nbsp;</p>')).toBe(false)
    expect(hasRenderableBody('<pre>code</pre>')).toBe(true)
    const entries = conversationEntries(baseDetail({
      reviews: [
        { id: 'r1', author: 'a', state: 'COMMENTED', body: '<p>&nbsp;</p>', submittedAt: 10 },
        { id: 'r2', author: 'b', state: 'APPROVED', body: null, submittedAt: 20 },
      ],
    }))
    expect(entries.map((entry) => entry.id)).toEqual(['r2'])
  })

  it('sorts reviews, comments, commits and threads oldest first', () => {
    const entries = conversationEntries(baseDetail({
      reviews: [{ id: 'r1', author: 'a', state: 'APPROVED', body: null, submittedAt: 20 }],
      comments: [{ id: 'c1', author: 'c', body: '<p>comment</p>', createdAt: 10 }],
      commits: [{ sha: 'abc1234', message: 'ship it', author: 'Ada', authorLogin: 'ada', committedAt: 25 }],
      threads: [thread('t1')],
    }))
    expect(entries.map((entry) => entry.kind)).toEqual(['comment', 'review', 'commit', 'thread'])
  })

  it('keys every entry by kind and id, numbering an id seen twice', () => {
    const review = { id: 'x1', author: 'a', state: 'APPROVED', body: null, submittedAt: 20 }
    const comment = { id: 'x1', author: 'c', body: '<p>one</p>', createdAt: 20 }
    expect(conversationEntries(baseDetail({ reviews: [review], comments: [comment], threads: [thread('t1')] })).map((e) => e.key)).toEqual(['review:x1', 'comment:x1', 'thread:t1'])
    const commit = { sha: 'abc', message: 'ship it', author: 'Ada', authorLogin: 'ada', committedAt: 5 }
    expect(conversationEntries(baseDetail({ commits: [commit, { ...commit, committedAt: 6 }] })).map((e) => e.key)).toEqual(['commit:abc', 'commit:abc#2'])
  })
})

describe('splitJobLog', () => {
  const ts = (s: string) => `2024-06-29T12:34:56.1234567Z ${s}`

  it('strips timestamps and CRLF', () => {
    expect(stripTimestamps(`${ts('hello')}\r\n${ts('world')}`)).toBe('hello\nworld')
  })

  it('slices per step when the groups match the steps', () => {
    const log = [ts('##[group]Set up job'), ts('a'), ts('##[endgroup]'), ts('##[group]Run tests'), ts('b'), ts('##[endgroup]')].join('\n')
    const { byStep } = splitJobLog(log, [{ number: 1 }, { number: 2 }])
    expect(byStep.get(1)).toBe('##[group]Set up job\na\n##[endgroup]')
    expect(byStep.get(2)).toBe('##[group]Run tests\nb\n##[endgroup]')
  })

  it('gives no slices when the counts differ', () => {
    const log = [ts('##[group]only one'), ts('x'), ts('##[endgroup]')].join('\n')
    const { byStep, full } = splitJobLog(log, [{ number: 1 }, { number: 2 }])
    expect(byStep.size).toBe(0)
    expect(full).toContain('##[group]only one')
  })
})

describe("a pull's merge state", () => {
  it('gives each state that holds a merge back a reason', () => {
    expect(mergeReason('BLOCKED', 'main')).toEqual({ tone: 'warn', text: "Required reviews or checks haven't passed." })
    expect(mergeReason('BEHIND', 'main')).toEqual({ tone: 'warn', text: 'This branch is behind main. Update it before merging.' })
    expect(mergeReason('DIRTY', 'main')).toEqual({ tone: 'danger', text: 'This branch has conflicts to resolve before it can merge.' })
    expect(mergeReason('DRAFT', 'main')).toEqual({ tone: 'neutral', text: "Drafts can't merge. Mark it ready for review first." })
    expect(mergeReason('UNKNOWN', 'main')).toEqual({ tone: 'neutral', text: 'GitHub is still working out whether this can merge.' })
  })

  it('warns about optional checks failing, and says nothing when clean', () => {
    expect(mergeReason('UNSTABLE', 'main')).toEqual({ tone: 'warn', text: "Some checks are failing, but they aren't required. It can still merge." })
    expect(mergeReason('CLEAN', 'main')).toBeNull()
    expect(mergeReason('HAS_HOOKS', 'main')).toBeNull()
    expect(mergeReason(null, null)).toBeNull()
    expect(mergeReason('BEHIND', null)?.text).toBe('This branch is behind its base. Update it before merging.')
  })
})
