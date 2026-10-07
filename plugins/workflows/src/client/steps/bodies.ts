// What a step's detail shows under its header, by kind. A kind without a body of its own shows its
// output as JSON.
import type { Component } from 'solid-js'
import type { WorkflowRunDetail, WorkflowStep } from '../../contract.ts'
import { CommandBody } from './CommandBody.tsx'
import { OutputBody } from './OutputBody.tsx'
import { QueryBody } from './QueryBody.tsx'

export type StepBodyProps = {
  run: WorkflowRunDetail
  step: WorkflowStep
  /** The streamed stdout and stderr the step has emitted since the tool started watching it. */
  tail: string
}

const BODIES: Record<string, Component<StepBodyProps>> = {
  'terminal:command': CommandBody,
  'database:query': QueryBody,
  'database:generate': QueryBody,
}

export const stepBody = (kind: string): Component<StepBodyProps> => BODIES[kind] ?? OutputBody
