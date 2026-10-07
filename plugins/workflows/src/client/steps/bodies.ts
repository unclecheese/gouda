// What a step's detail shows under its header, by kind. A kind without a body of its own shows its
// output as JSON.
import type { Component, JSX } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import type { WorkflowRunDetail, WorkflowStep } from '../../contract.ts'
import type { WorkflowsApi } from '../api.ts'
import { AgentBody } from './AgentBody.tsx'
import { CommandBody } from './CommandBody.tsx'
import { GateBody } from './GateBody.tsx'
import { OutputBody } from './OutputBody.tsx'
import { QueryBody } from './QueryBody.tsx'

/** How the host shows the Claude sessions agent steps run in. */
export type StepSessions = {
  /** Every session the host knows of, to find a step's among. */
  list(): readonly Session[]
  /** The session's transcript, live. */
  view(session: Session): JSX.Element
  /** Shows the session in the Agent tool. */
  open(session: Session): void
}

export type StepBodyProps = {
  run: WorkflowRunDetail
  step: WorkflowStep
  /** The streamed stdout and stderr the step has emitted since the tool started watching it. */
  tail: string
  api: WorkflowsApi
  /** Absent where the host can't show sessions; agent steps then show their output. */
  sessions?: StepSessions
  onError(error: unknown): void
}

const BODIES: Record<string, Component<StepBodyProps>> = {
  agent: AgentBody,
  decide: AgentBody,
  'ci-loop': AgentBody,
  'terminal:command': CommandBody,
  'database:query': QueryBody,
  'database:generate': QueryBody,
  'gate-human': GateBody,
}

export const stepBody = (kind: string): Component<StepBodyProps> => BODIES[kind] ?? OutputBody
