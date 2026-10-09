// What a step's detail shows under its header, by the body its kind asks for. A kind that asks for
// none shows its output as JSON.
import type { Component, JSX } from 'solid-js'
import type { Session } from '@gouda/protocol/domain.ts'
import type { StepBodyHint, WorkflowRef, WorkflowRunDetail, WorkflowSource, WorkflowStep } from '../../contract.ts'
import type { WorkflowStepEventBody } from '../../step-events.ts'
import type { WorkflowsApi } from '../api.ts'
import { AgentBody } from './AgentBody.tsx'
import { ChecksBody } from './ChecksBody.tsx'
import { ChildRunsBody } from './ChildRunsBody.tsx'
import { CommandBody } from './CommandBody.tsx'
import { ConditionBody } from './ConditionBody.tsx'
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

/** Where the host can take you from a run. Each is absent where the host can't. */
export type HostNavigation = {
  /** Shows a run in its worktree's Workflows tool. */
  openRun?(worktreeId: string, runId: string): void
  /** A worktree's name, for one the host knows. */
  worktreeName?(worktreeId: string): string | undefined
  /** Goes to a worktree, such as one a step made. */
  openWorktree?(worktreeId: string): void
  /** Opens a workflow file in its worktree's Workflows tool, to edit. */
  editWorkflow?(worktreeId: string, ref: WorkflowRef): void
  /** Opens a new workflow in its worktree's Workflows tool for Claude to draft from `description`. `unwritten` is the file it would be. */
  draftWorkflow?(worktreeId: string, unwritten: WorkflowSource, description: string): void
}

export type StepBodyProps = {
  run: WorkflowRunDetail
  step: WorkflowStep
  /** The streamed stdout and stderr the step has emitted since the tool started watching it. */
  tail: string
  /** The last progress the step has emitted since the tool started watching it, other than its output. */
  progress?: WorkflowStepEventBody
  /** The time now, ticking, for what counts up while the step runs. */
  now: number
  api: WorkflowsApi
  /** Absent where the host can't show sessions; agent steps then show their output. */
  sessions?: StepSessions
  navigation: HostNavigation
  onError(error: unknown): void
}

const BODIES: Record<StepBodyHint, Component<StepBodyProps>> = {
  agent: AgentBody,
  command: CommandBody,
  query: QueryBody,
  gate: GateBody,
  checks: ChecksBody,
  condition: ConditionBody,
  output: OutputBody,
  children: ChildRunsBody,
}

export const stepBody = (hint: StepBodyHint | undefined): Component<StepBodyProps> => BODIES[hint ?? 'output'] ?? OutputBody
