// Workflow files as the editor reads and writes them. Every path is a file name inside one of the two
// layers' folders, and every write goes to a temp file there first, then renames over the file.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { badRequest, conflict, notFound } from '@gouda/server/http.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { isTable } from '@gouda/core/values.ts'
import { refId, type LoadedWorkflow, type SaveWorkflowSource, type WorkflowCheck, type WorkflowDef, type WorkflowLayer, type WorkflowRef, type WorkflowProblem, type WorkflowSource } from '../contract.ts'
import { workflowProblems, type WorkflowValidationCatalog } from './definition.ts'
import { readWorkflowFiles, workflowsDir } from './files.ts'
import { parseWorkflowToml, writeWorkflowToml } from '../toml.ts'
import { workflowTree } from './tree.ts'

const LAYERS: ReadonlySet<string> = new Set<WorkflowLayer>(['repo', 'user'])

export const otherLayer = (layer: WorkflowLayer): WorkflowLayer => (layer === 'repo' ? 'user' : 'repo')

const MAX_FILE_NAME = 64

/** What a new workflow starts as: its name and one step that asks Claude. */
const template = (name: string): WorkflowDef => ({
  formatVersion: 1,
  name,
  steps: [{ id: 'ask', name: 'Ask Claude', kind: 'agent', prompt: 'Say what Claude should do.' }],
})

export const sourceHash = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A file name made from a workflow's name: lower case, with each run of anything else a dash. Empty when the name has no letters or digits. */
export function workflowFileName(name: string): string {
  const slug = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')
  return slug.replace(/^-+/, '').slice(0, MAX_FILE_NAME).replace(/-+$/, '')
}

/** The ref a route names, refused unless the layer is one of the two and the file name stays in its folder. */
export function workflowRef(layer: string | undefined, file: string | undefined): WorkflowRef {
  if (!layer || !LAYERS.has(layer)) throw badRequest('invalid_layer', "A workflow is in the 'repo' or the 'user' layer.")
  if (!file || file === '.' || file === '..' || /[/\\\0]/.test(file)) throw badRequest('invalid_file', 'That isn’t a workflow file name.')
  return { layer: layer as WorkflowLayer, file }
}

/** The repo layer is the worktree's checkout, and the user layer the home folder. */
export class WorkflowSources {
  readonly #home: string
  readonly #catalog: WorkflowValidationCatalog

  constructor(home: string, catalog: WorkflowValidationCatalog) {
    this.#home = home
    this.#catalog = catalog
  }

  read(worktree: Worktree, ref: WorkflowRef): WorkflowSource {
    const text = this.#text(worktree, ref)
    if (text == null) throw notFound('Workflow file')
    return this.#source(worktree, ref, text)
  }

  /** Unsaved text, or a definition, checked as if it were the file. */
  check(worktree: Worktree, ref: WorkflowRef, body: { text?: unknown; definition?: unknown }): WorkflowCheck {
    if (typeof body.text === 'string') {
      const parsed = this.#parse(worktree, ref, body.text)
      return { ...parsed, toml: parsed.definition && writeWorkflowToml(parsed.definition) }
    }
    if (!isTable(body.definition)) throw badRequest('invalid_body', 'Send the TOML text or a definition to check.')
    let toml: string
    try {
      toml = writeWorkflowToml(body.definition as WorkflowDef)
    } catch (error) {
      return { definition: null, problems: [messageOf(error, 'unwritable workflow')], toml: null }
    }
    return { ...this.#parse(worktree, ref, toml), toml }
  }

  /** Writes the file unless it changed since `baseHash`, which is refused with what it holds now. */
  save(worktree: Worktree, ref: WorkflowRef, body: Partial<SaveWorkflowSource>): WorkflowSource {
    if (typeof body.baseHash !== 'string') throw badRequest('invalid_body', 'Say which version of the file this replaces.')
    const text = typeof body.text === 'string' ? body.text : isTable(body.definition) ? this.#write(body.definition as WorkflowDef) : null
    if (text == null) throw badRequest('invalid_body', 'Send the TOML text or a definition to save.')
    const current = this.#text(worktree, ref)
    if (current == null || sourceHash(current) !== body.baseHash) {
      throw conflict('workflow_changed', current == null ? 'This workflow’s file is gone.' : 'This workflow’s file changed since you opened it.', {
        current: current == null ? null : this.#source(worktree, ref, current),
      })
    }
    this.#put(worktree, ref, text)
    return this.#source(worktree, ref, text)
  }

  /** A new file holding `text`, or else the template, named from `name`. A preview writes nothing. */
  create(worktree: Worktree, layer: WorkflowLayer, name: string, { text, preview = false }: { text?: string; preview?: boolean } = {}): WorkflowSource {
    const file = workflowFileName(name)
    if (!file) throw badRequest('invalid_name', 'Give the workflow a name with a letter or digit in it.')
    const ref = { layer, file }
    if (existsSync(this.#path(worktree, ref))) throw conflict('workflow_exists', `There’s already a workflow file called ${file}.toml there.`)
    const content = text ?? writeWorkflowToml(template(name.trim()))
    if (!preview) this.#put(worktree, ref, content)
    return this.#source(worktree, ref, content)
  }

  remove(worktree: Worktree, ref: WorkflowRef): void {
    const path = this.#path(worktree, ref)
    if (!existsSync(path)) throw notFound('Workflow file')
    rmSync(path)
  }

  /** Copies the file to the same name in the other layer, unless one is there already. */
  duplicate(worktree: Worktree, ref: WorkflowRef): WorkflowSource {
    const text = this.#text(worktree, ref)
    if (text == null) throw notFound('Workflow file')
    const copy = { layer: otherLayer(ref.layer), file: ref.file }
    if (existsSync(this.#path(worktree, copy))) throw conflict('workflow_exists', `There’s already a workflow file called ${ref.file}.toml there.`)
    this.#put(worktree, copy, text)
    return this.#source(worktree, copy, text)
  }

  #base(worktree: Worktree, layer: WorkflowLayer): string {
    return layer === 'repo' ? worktree.path : this.#home
  }

  #path(worktree: Worktree, ref: WorkflowRef): string {
    return join(workflowsDir(this.#base(worktree, ref.layer)), `${ref.file}.toml`)
  }

  #text(worktree: Worktree, ref: WorkflowRef): string | null {
    try {
      return readFileSync(this.#path(worktree, ref), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  #put(worktree: Worktree, ref: WorkflowRef, text: string): void {
    const path = this.#path(worktree, ref)
    mkdirSync(workflowsDir(this.#base(worktree, ref.layer)), { recursive: true })
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`
    try {
      writeFileSync(temp, text)
      renameSync(temp, path)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
  }

  #write(definition: WorkflowDef): string {
    try {
      return writeWorkflowToml(definition)
    } catch (error) {
      throw badRequest('invalid_definition', messageOf(error, 'That definition can’t be written as TOML.'))
    }
  }

  #source(worktree: Worktree, ref: WorkflowRef, text: string): WorkflowSource {
    return { id: refId(ref), ...ref, path: this.#path(worktree, ref), text, hash: sourceHash(text), ...this.#parse(worktree, ref, text) }
  }

  /** The text as a definition and what's wrong with it, as the catalogue would list the file, with those problems it can place. */
  #parse(worktree: Worktree, ref: WorkflowRef, text: string): Pick<WorkflowCheck, 'definition' | 'problems' | 'placed'> {
    let definition: WorkflowDef
    try {
      definition = parseWorkflowToml(text, ref.file)
    } catch (error) {
      return { definition: null, problems: [messageOf(error, 'unreadable workflow file')] }
    }
    const found = workflowProblems(definition, this.#catalog)
    if (found.length) {
      const placed = found.filter((problem): problem is Required<WorkflowProblem> => problem.at != null)
      return { definition, problems: found.map((problem) => problem.message), ...(placed.length ? { placed } : {}) }
    }
    // Its tree is checked against the other files as they are on disk, with this one in place of its own file.
    const id = refId(ref)
    const listing = readWorkflowFiles(worktree.path, this.#home, this.#catalog)
    const loaded: LoadedWorkflow = { ...definition, id, ...ref }
    const others = { workflows: [...listing.workflows.filter((workflow) => workflow.id !== id), loaded], errors: listing.errors.filter((error) => error.id !== id) }
    return { definition, problems: workflowTree(loaded, others).problems }
  }
}
