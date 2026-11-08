import type { StepKindContribution, StepValidator } from '@gouda/plugin-workflows/contract.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { GUIDE_FOCUS_MAX_CHARS, guidePath, type Guide } from '../../guide/model.ts'
import type { Guides } from './guides.ts'
import { BACKGROUND_CHARS } from './prompt.ts'

export const GUIDE_KIND = 'github:review-guide'

type GuideConfig = { focus?: unknown; background?: unknown }

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

const GUIDE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    outline: { type: 'string' },
    steps: { type: 'array', items: { type: 'string' } },
    risks: { type: 'number' },
    lookClosely: { type: 'number' },
    explains: { type: 'number' },
    uncovered: { type: 'number' },
  },
  required: ['summary', 'outline', 'steps', 'risks', 'lookClosely', 'explains', 'uncovered'],
}

const validate: StepValidator = (step, { label }) => {
  const focus = (step.with as GuideConfig | undefined)?.focus
  return typeof focus === 'string' && !focus.includes('${') && focus.trim().length > GUIDE_FOCUS_MAX_CHARS
    ? [`${label} has a focus over ${GUIDE_FOCUS_MAX_CHARS.toLocaleString('en')} characters. Put longer context in its background.`]
    : []
}

/** What the step hands on: the summary and a line per step as text, and counts a condition can branch on. */
function guideOutput(guide: Guide) {
  const notes = guidePath(guide).flatMap((step) => step.notes)
  const count = (tone: string) => notes.filter((note) => note.tone === tone).length
  const outline = [guide.summary, '', ...guide.steps.map((step) => `- ${step.title}`)].join('\n')
  return {
    result: outline,
    structured: {
      summary: guide.summary,
      outline,
      steps: guide.steps.map((step) => step.title),
      risks: count('risk'),
      lookClosely: count('attention'),
      explains: count('explain'),
      uncovered: guide.uncovered.length,
    },
  }
}

/**
 * `github:review-guide`: writes the review guide of the run's worktree's pull request and waits for it, so it's ready in
 * the Guide tab. A guide already written for the same commits is kept, and one already being written is waited on.
 * `guides` is null until the plugin inits.
 */
export function guideStep(guides: () => Guides | null): StepKindContribution {
  return {
    describe: {
      label: 'Write a review guide',
      description: 'Have Claude lay the pull request out as a path to review, core changes first, with notes on the lines worth stopping at, so the guide is ready in its Guide tab. A guide already written for the same commits is kept.',
      icon: 'agent',
      body: 'agent',
      fields: [
        { id: 'focus', label: 'Focus', type: 'textarea', templates: true, hint: `What the guide should pay attention to. At most ${GUIDE_FOCUS_MAX_CHARS.toLocaleString('en')} characters.` },
        {
          id: 'background',
          label: 'Background',
          type: 'textarea',
          templates: true,
          placeholder: '${steps.implement.output}',
          hint: `Why the change exists, such as the plan or an earlier step’s report. Past ${BACKGROUND_CHARS.toLocaleString('en')} characters it’s cut.`,
        },
      ],
      output: {
        description: 'The guide’s `summary`; its `outline`, the summary then a line per step, as text for a later prompt; the step titles; and counts a condition can branch on: `risks`, `lookClosely` and `explains` notes, and the hunks it left `uncovered`.',
        schema: GUIDE_OUTPUT_SCHEMA,
      },
    },
    validate,
    handler: async (ctx) => {
      const ready = guides()
      if (!ready) return { status: 'failed', error: 'The github plugin has not started.' }
      const config = (ctx.def.with ?? {}) as GuideConfig
      const admission = ctx.reserveTurn()
      if (!admission.admitted) return { status: 'safety-rail', error: admission.error }
      let run
      try {
        run = await ready.start(ctx.worktreeId, {
          focus: textOf(config.focus),
          background: textOf(config.background),
          reuse: true,
          turn: {
            origin: { kind: 'workflow', runId: ctx.run.id, stepId: ctx.step.stepId },
            title: `${ctx.def.name} · ${ctx.run.name}`,
            onEvent: ({ event }) => {
              if (event.type === 'request' && event.resolution === undefined) ctx.needsYou()
            },
            onLateUsage: (usage) => admission.amend(usage),
          },
        })
      } catch (error) {
        admission.release()
        return { status: 'failed', error: messageOf(error) }
      }
      // A guide kept as it was, or one someone else started, isn't this step's to pay for or to stop.
      if (!run.started) admission.release()
      let outcome
      if (run.started) {
        // Stopping ends the turn, which then says what it spent.
        const stop = () => ready.stop(ctx.worktreeId)
        ctx.signal.addEventListener('abort', stop, { once: true })
        if (ctx.signal.aborted) stop()
        outcome = await run.finished
        ctx.signal.removeEventListener('abort', stop)
      } else {
        const cancelled = new Promise<null>((resolve) => {
          if (ctx.signal.aborted) resolve(null)
          else ctx.signal.addEventListener('abort', () => resolve(null), { once: true })
        })
        outcome = await Promise.race([run.finished, cancelled])
      }
      const over = run.started && outcome ? admission.settle(outcome.usage) : null
      if (!outcome || outcome.status === 'stopped' || ctx.signal.aborted) return { status: 'cancelled', error: 'Step cancelled.' }
      if (over) return { status: 'safety-rail', error: over, sessionId: outcome.sessionId }
      if (outcome.status === 'failed' || !outcome.guide) return { status: 'failed', error: outcome.error ?? "Claude didn't write the guide.", sessionId: outcome.sessionId }
      return { status: 'done', ...guideOutput(outcome.guide), sessionId: outcome.sessionId }
    },
  }
}
