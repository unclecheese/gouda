import { createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import type { AgentQuestion, RequestResolution } from '../contract/events.ts'
import type { RequestEvent } from './model.ts'

type Answers = Record<string, string | string[]>

/**
 * The needs-input card. Number keys pick an answer while it's the live request, unless focus is in
 * a text field. A form with several questions answers each in turn; a multi-select question toggles
 * options until Continue, and a question without options is answered in a text field.
 */
export function RequestCard(props: { request: RequestEvent; live: boolean; onAnswer(resolution: RequestResolution): void }) {
  const questions = () => props.request.questions ?? []
  const [step, setStep] = createSignal(0)
  const [answers, setAnswers] = createSignal<Answers>({})
  const [picked, setPicked] = createSignal<string[]>([])
  const [typing, setTyping] = createSignal(false)
  const [text, setText] = createSignal('')
  let input: HTMLInputElement | undefined

  const question = (): AgentQuestion | undefined => questions()[step()]
  const freeText = () => !question()?.options?.length
  const multiple = () => !!question()?.multiple && !freeText()
  const showInput = () => !!question() && (freeText() || typing())

  const advance = (answer: string | string[] | null) => {
    const q = question()!
    const next = { ...answers() }
    if (answer != null && answer.length) next[q.id] = answer
    setAnswers(next)
    setPicked([])
    setTyping(false)
    setText('')
    if (step() + 1 < questions().length) setStep(step() + 1)
    else props.onAnswer({ answers: next })
  }

  const finish = () => {
    const typed = text().trim()
    if (multiple()) advance(typed ? [...picked(), typed] : picked())
    else if (freeText()) advance(typed || null)
    else if (typed) advance(typed)
  }

  const toggle = (label: string) => setPicked((list) => (list.includes(label) ? list.filter((l) => l !== label) : [...list, label]))
  const typeInstead = () => {
    setTyping(true)
    queueMicrotask(() => input?.focus())
  }

  type Choice = { label: string; pick(): void; other?: boolean; pressed?: boolean }
  const choices = (): Choice[] => {
    const q = question()
    if (!q) return (props.request.options ?? []).map((o) => ({ label: o.label, pick: () => props.onAnswer({ optionId: o.id }) }))
    if (freeText()) return []
    const options = (q.options ?? []).map((o): Choice => (
      multiple()
        ? { label: o.label, pick: () => toggle(o.label), pressed: picked().includes(o.label) }
        : { label: o.label, pick: () => advance(o.label) }
    ))
    return typing() ? options : [...options, { label: 'Type something else…', pick: typeInstead, other: true }]
  }

  const onKey = (event: KeyboardEvent) => {
    if (!props.live || event.metaKey || event.ctrlKey || event.altKey) return
    const target = event.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    const n = Number(event.key)
    if (!Number.isInteger(n) || n < 1) return
    const choice = choices()[n - 1]
    if (choice) {
      event.preventDefault()
      choice.pick()
    }
  }
  onMount(() => window.addEventListener('keydown', onKey))
  onCleanup(() => window.removeEventListener('keydown', onKey))

  return (
    <div class="needs-input" role="group" aria-label="Needs input">
      <div class="needs-input-label"><span class="dot" />needs input</div>
      <div class="needs-input-title">{question()?.prompt ?? props.request.title}</div>
      <Show when={question()?.header || (!question() && props.request.detail)}>
        <div class="needs-input-detail">{question()?.header ?? props.request.detail}</div>
      </Show>
      <Show when={!question() && props.request.body}>
        <pre class="needs-input-body" aria-label="To be posted">{props.request.body}</pre>
      </Show>
      <Show when={choices().length}>
        <div class="answers">
          <For each={choices()}>
            {(choice, i) => (
              <button
                type="button"
                class="answer"
                data-other={choice.other ? '' : undefined}
                data-picked={choice.pressed ? '' : undefined}
                aria-pressed={multiple() && !choice.other ? !!choice.pressed : undefined}
                onClick={() => choice.pick()}
              >
                <span class="n">{i() + 1}</span>
                {choice.label}
                <Show when={!choice.other}><span class="arrow">{multiple() ? (choice.pressed ? '✓' : '') : '→'}</span></Show>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={showInput()}>
        <input
          ref={input}
          class="g-input answer-input"
          aria-label="Your answer"
          placeholder={freeText() ? 'Type an answer, or leave it blank' : 'Type your answer'}
          value={text()}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.isComposing) {
              e.preventDefault()
              finish()
            } else if (e.key === 'Escape' && typing()) {
              e.stopPropagation()
              setTyping(false)
              setText('')
            }
          }}
        />
      </Show>
      <Show when={question()}>
        <div class="answer-actions">
          <Show when={multiple() || freeText() || typing()}>
            <button type="button" class="g-button" data-variant="filled" disabled={!freeText() && !multiple() && !text().trim()} onClick={finish}>Continue</button>
          </Show>
          <For each={props.request.options ?? []}>
            {(option) => <button type="button" class="g-button" data-variant="quiet" onClick={() => props.onAnswer({ optionId: option.id })}>{option.label}</button>}
          </For>
        </div>
      </Show>
    </div>
  )
}

export function resolutionLabel(request: RequestEvent): string {
  const r = request.resolution as Record<string, unknown> | undefined
  if (!r || r.cancelled) return 'cancelled'
  if (typeof r.optionId === 'string') return request.options?.find((o) => o.id === r.optionId)?.label ?? r.optionId
  if (r.answers && typeof r.answers === 'object') return Object.values(r.answers as Record<string, unknown>).flat().join(', ')
  return 'answered'
}
