import { parse as parseYaml } from 'yaml'
import type { JobDefinition, StepDefinition } from '../services/types.ts'

export interface EventFilter {
  branches?: string[]
  branchesIgnore?: string[]
  tags?: string[]
  tagsIgnore?: string[]
  paths?: string[]
  pathsIgnore?: string[]
  types?: string[]
}

export interface DispatchInput {
  name: string
  description: string
  required: boolean
  default: string
  type: 'string' | 'boolean' | 'choice'
  options?: string[]
}

export interface WorkflowTriggers {
  push?: EventFilter
  pull_request?: EventFilter
  workflow_dispatch?: { inputs: DispatchInput[] }
}

export interface WorkflowJob {
  key: string
  name: string
  runsOn: string[]
  needs: string[]
  timeoutMinutes: number | null
  definition: JobDefinition
  /** Only `if: false` / `if: ${{ false }}` style constants are honoured; anything else is a parse error. */
  condition: 'always' | 'never'
}

export interface Workflow {
  name: string
  on: WorkflowTriggers
  env: Record<string, string>
  jobs: WorkflowJob[]
}

export type ParseResult = { ok: true; workflow: Workflow } | { ok: false; errors: string[] }

export const WORKFLOW_DIRS = ['.cairn/workflows', '.github/workflows']

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function strList(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string') return [v]
  if (Array.isArray(v)) return v.map(String)
  return undefined
}

function envMap(v: unknown, errors: string[], where: string): Record<string, string> {
  if (v === undefined || v === null) return {}
  if (!isObj(v)) {
    errors.push(`${where}: env must be a mapping`)
    return {}
  }
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      errors.push(`${where}: invalid env name "${k}"`)
      continue
    }
    out[k] = val === null || val === undefined ? '' : String(val)
  }
  return out
}

function parseFilter(v: unknown, errors: string[], where: string): EventFilter {
  if (v === null || v === undefined) return {}
  if (!isObj(v)) {
    errors.push(`${where}: expected a mapping of filters`)
    return {}
  }
  return {
    branches: strList(v.branches),
    branchesIgnore: strList(v['branches-ignore']),
    tags: strList(v.tags),
    tagsIgnore: strList(v['tags-ignore']),
    paths: strList(v.paths),
    pathsIgnore: strList(v['paths-ignore']),
    types: strList(v.types),
  }
}

function parseTriggers(raw: unknown, errors: string[]): WorkflowTriggers {
  const on: WorkflowTriggers = {}
  const known = ['push', 'pull_request', 'workflow_dispatch']
  const apply = (name: string, cfg: unknown) => {
    if (!known.includes(name)) {
      errors.push(`on: unsupported event "${name}" (supported: ${known.join(', ')})`)
      return
    }
    if (name === 'workflow_dispatch') {
      const inputs: DispatchInput[] = []
      if (isObj(cfg) && isObj(cfg.inputs)) {
        for (const [k, def] of Object.entries(cfg.inputs)) {
          const d = isObj(def) ? def : {}
          const type = d.type === 'boolean' || d.type === 'choice' ? d.type : 'string'
          inputs.push({
            name: k,
            description: d.description ? String(d.description) : '',
            required: d.required === true,
            default: d.default === undefined || d.default === null ? '' : String(d.default),
            type,
            options: type === 'choice' ? strList(d.options) : undefined,
          })
        }
      }
      on.workflow_dispatch = { inputs }
      return
    }
    on[name as 'push' | 'pull_request'] = parseFilter(cfg, errors, `on.${name}`)
  }
  if (typeof raw === 'string') apply(raw, null)
  else if (Array.isArray(raw)) for (const e of raw) apply(String(e), null)
  else if (isObj(raw)) for (const [k, v] of Object.entries(raw)) apply(k, v)
  else errors.push('on: must be a string, list, or mapping')
  return on
}

function parseStep(
  raw: unknown,
  idx: number,
  errors: string[],
  where: string,
): StepDefinition | null {
  if (!isObj(raw)) {
    errors.push(`${where}: step ${idx + 1} must be a mapping`)
    return null
  }
  const step: StepDefinition = { name: raw.name ? String(raw.name) : '' }
  if (raw.uses !== undefined) {
    const uses = String(raw.uses)
    // Checkout happens automatically; treat the ubiquitous action as a no-op so existing
    // GitHub workflows port over. Every other action is unsupported.
    if (/^actions\/checkout(@|$)/.test(uses)) {
      step.uses = uses
      step.name ||= 'Checkout (automatic)'
      return step
    }
    errors.push(
      `${where}: step ${idx + 1} uses "${uses}" — reusable actions are not supported; use run: instead`,
    )
    return null
  }
  if (typeof raw.run !== 'string' || !raw.run.trim()) {
    errors.push(`${where}: step ${idx + 1} needs a non-empty run:`)
    return null
  }
  step.run = raw.run
  step.name ||= raw.run.trim().split('\n')[0]!.slice(0, 80)
  if (raw.shell !== undefined) step.shell = String(raw.shell)
  if (raw['working-directory'] !== undefined)
    step.workingDirectory = String(raw['working-directory'])
  if (raw.env !== undefined) step.env = envMap(raw.env, errors, `${where} step ${idx + 1}`)
  if (raw['continue-on-error'] === true) step.continueOnError = true
  if (raw['timeout-minutes'] !== undefined) {
    const n = Number(raw['timeout-minutes'])
    if (Number.isFinite(n) && n > 0) step.timeoutMinutes = n
  }
  if (raw.if !== undefined) {
    const cond = String(raw.if).trim()
    if (!/^(\$\{\{\s*)?(always\(\)|true|success\(\))(\s*\}\})?$/.test(cond)) {
      errors.push(
        `${where}: step ${idx + 1} if: expressions are not supported (only always()/success())`,
      )
    }
  }
  return step
}

function normalizeRunsOn(v: unknown, errors: string[], where: string): string[] {
  let labels: string[] = []
  if (typeof v === 'string') labels = [v]
  else if (Array.isArray(v)) labels = v.map(String)
  else if (isObj(v) && v.labels !== undefined) labels = strList(v.labels) ?? []
  else if (v === undefined) labels = ['self-hosted']
  else errors.push(`${where}: runs-on must be a string or list`)
  labels = labels.map((l) => l.trim()).filter(Boolean)
  // Hosted GitHub labels map onto the generic self-hosted pool with a matching OS hint.
  const mapped: string[] = []
  for (const l of labels) {
    const low = l.toLowerCase()
    if (/^ubuntu-/.test(low)) mapped.push('self-hosted', 'linux')
    else if (/^windows-/.test(low)) mapped.push('self-hosted', 'windows')
    else if (/^macos-/.test(low)) mapped.push('self-hosted', 'macos')
    else mapped.push(l)
  }
  if (mapped.length === 0) mapped.push('self-hosted')
  return [...new Set(mapped)]
}

export function parseWorkflow(
  text: string,
  filePath: string,
  defaults: { timeoutMinutes: number } = { timeoutMinutes: 60 },
): ParseResult {
  const errors: string[] = []
  let doc: unknown
  try {
    doc = parseYaml(text)
  } catch (err) {
    return {
      ok: false,
      errors: [`YAML parse error: ${err instanceof Error ? err.message : String(err)}`],
    }
  }
  if (!isObj(doc)) return { ok: false, errors: ['workflow must be a YAML mapping'] }
  const name = doc.name
    ? String(doc.name)
    : filePath
        .split('/')
        .pop()!
        .replace(/\.ya?ml$/, '')
  // YAML 1.1 parses bare `on` as boolean true in some parsers; `yaml` v2 uses core schema so `on` stays a string key.
  const onRaw = doc.on ?? (doc as Record<string, unknown>).true
  if (onRaw === undefined) errors.push('workflow needs an on: trigger')
  const on = parseTriggers(onRaw ?? {}, errors)
  const env = envMap(doc.env, errors, 'workflow')
  const jobs: WorkflowJob[] = []
  if (!isObj(doc.jobs) || Object.keys(doc.jobs).length === 0)
    errors.push('workflow needs at least one job under jobs:')
  else {
    for (const [key, rawJob] of Object.entries(doc.jobs)) {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
        errors.push(`jobs: invalid job id "${key}"`)
        continue
      }
      if (!isObj(rawJob)) {
        errors.push(`jobs.${key}: must be a mapping`)
        continue
      }
      const where = `jobs.${key}`
      const steps: StepDefinition[] = []
      if (!Array.isArray(rawJob.steps) || rawJob.steps.length === 0)
        errors.push(`${where}: needs a non-empty steps: list`)
      else
        rawJob.steps.forEach((s, i) => {
          const st = parseStep(s, i, errors, where)
          if (st) steps.push(st)
        })
      let condition: 'always' | 'never' = 'always'
      if (rawJob.if !== undefined) {
        const cond = String(rawJob.if).trim()
        if (/^(\$\{\{\s*)?false(\s*\}\})?$/.test(cond)) condition = 'never'
        else if (!/^(\$\{\{\s*)?(true|always\(\))(\s*\}\})?$/.test(cond))
          errors.push(`${where}: if: expressions are not supported`)
      }
      const timeout =
        rawJob['timeout-minutes'] !== undefined ? Number(rawJob['timeout-minutes']) : null
      let container: string | null = null
      if (typeof rawJob.container === 'string') container = rawJob.container
      else if (isObj(rawJob.container) && rawJob.container.image)
        container = String(rawJob.container.image)
      let checkout = true
      let fetchDepth = 1
      if (isObj(rawJob.checkout)) {
        if (rawJob.checkout.enabled === false) checkout = false
        if (rawJob.checkout['fetch-depth'] !== undefined)
          fetchDepth = Number(rawJob.checkout['fetch-depth']) || 0
      } else if (rawJob.checkout === false) checkout = false
      jobs.push({
        key,
        name: rawJob.name ? String(rawJob.name) : key,
        runsOn: normalizeRunsOn(rawJob['runs-on'], errors, where),
        needs: strList(rawJob.needs) ?? [],
        timeoutMinutes:
          timeout !== null && Number.isFinite(timeout) && timeout > 0 ? timeout : null,
        condition,
        definition: {
          steps,
          env: envMap(rawJob.env, errors, where),
          container,
          checkout,
          fetchDepth,
        },
      })
    }
    // Validate needs graph
    const keys = new Set(jobs.map((j) => j.key))
    for (const j of jobs) {
      for (const n of j.needs)
        if (!keys.has(n)) errors.push(`jobs.${j.key}: needs unknown job "${n}"`)
    }
    if (hasCycle(jobs)) errors.push('jobs: needs graph contains a cycle')
  }
  if (errors.length) return { ok: false, errors }
  for (const j of jobs) if (j.timeoutMinutes === null) j.timeoutMinutes = defaults.timeoutMinutes
  return { ok: true, workflow: { name, on, env, jobs } }
}

function hasCycle(jobs: WorkflowJob[]): boolean {
  const state = new Map<string, number>()
  const byKey = new Map(jobs.map((j) => [j.key, j]))
  const visit = (k: string): boolean => {
    const s = state.get(k) ?? 0
    if (s === 1) return true
    if (s === 2) return false
    state.set(k, 1)
    for (const n of byKey.get(k)?.needs ?? []) if (byKey.has(n) && visit(n)) return true
    state.set(k, 2)
    return false
  }
  return jobs.some((j) => visit(j.key))
}

export function isWorkflowFile(name: string): boolean {
  return /\.ya?ml$/i.test(name)
}
