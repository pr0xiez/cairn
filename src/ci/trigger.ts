import type { AppContext, RefsUpdatedPayload } from '../context.ts'
import { type GitRepo, ZERO_SHA } from '../git/repo.ts'
import { validation } from '../lib/errors.ts'
import { matchesFilters } from '../lib/glob.ts'
import { getPull, syncPullsAfterRefUpdates } from '../services/pulls.ts'
import type { RepoWithOwner, UserRow, WorkflowRunRow } from '../services/types.ts'
import { createRun } from './runs.ts'
import {
  type EventFilter,
  isWorkflowFile,
  parseWorkflow,
  WORKFLOW_DIRS,
  type Workflow,
} from './workflow.ts'

export interface WorkflowFile {
  path: string
  result: ReturnType<typeof parseWorkflow>
}

/** Read and parse every workflow file present at `sha`. */
export async function loadWorkflows(
  ctx: AppContext,
  git: GitRepo,
  sha: string,
): Promise<WorkflowFile[]> {
  const out: WorkflowFile[] = []
  for (const dir of WORKFLOW_DIRS) {
    const entries = await git.listDir(sha, dir)
    for (const e of entries) {
      if (e.type !== 'blob' || !isWorkflowFile(e.name)) continue
      const buf = await git.readBlob(sha, e.path, 512 * 1024)
      if (!buf) continue
      out.push({
        path: e.path,
        result: parseWorkflow(buf.toString('utf8'), e.path, {
          timeoutMinutes: ctx.config.defaultJobTimeoutMinutes,
        }),
      })
    }
  }
  return out
}

function branchSelected(f: EventFilter, branch: string): boolean {
  if (f.branches && !matchesFilters(f.branches, branch)) return false
  if (f.branchesIgnore?.some((p) => matchesFilters([p], branch))) return false
  return true
}

function tagSelected(f: EventFilter, tag: string): boolean {
  if (f.tags && !matchesFilters(f.tags, tag)) return false
  if (f.tagsIgnore) for (const p of f.tagsIgnore) if (matchesFilters([p], tag)) return false
  return true
}

async function pathsSelected(
  f: EventFilter,
  git: GitRepo,
  oldSha: string,
  newSha: string,
): Promise<boolean> {
  if (!f.paths && !f.pathsIgnore) return true
  if (oldSha === ZERO_SHA) return true
  let changed: string[] = []
  try {
    const { git: run } = await import('../git/exec.ts')
    const out = await run(['--git-dir', git.path, 'diff', '--name-only', oldSha, newSha])
    changed = out.split('\n').filter(Boolean)
  } catch {
    return true
  }
  if (changed.length === 0) return false
  if (f.paths) return changed.some((p) => matchesFilters(f.paths, p))
  if (f.pathsIgnore)
    return changed.some((p) => !f.pathsIgnore!.some((pat) => matchesFilters([pat], p)))
  return true
}

/** Handles pushes: syncs PR heads, then creates runs for matching `push` workflows. */
export async function onRefsUpdated(
  ctx: AppContext,
  payload: RefsUpdatedPayload,
): Promise<WorkflowRunRow[]> {
  const { repo, updates, actor } = payload
  const git = ctx.gitRepo(repo)
  const created: WorkflowRunRow[] = []

  // PR bookkeeping first, so pull_request runs see fresh head shas.
  const { synchronized } = await syncPullsAfterRefUpdates(ctx, repo, updates, actor)

  for (const u of updates) {
    if (u.newSha === ZERO_SHA) continue
    const isBranch = u.ref.startsWith('refs/heads/')
    const isTag = u.ref.startsWith('refs/tags/')
    if (!isBranch && !isTag) continue
    const short = u.ref.replace(/^refs\/(heads|tags)\//, '')
    let workflows: WorkflowFile[]
    try {
      workflows = await loadWorkflows(ctx, git, u.newSha)
    } catch (err) {
      ctx.log.warn('failed to read workflows', { repo: repo.full_name, sha: u.newSha, err })
      continue
    }
    for (const wf of workflows) {
      if (!wf.result.ok) {
        ctx.log.info('skipping invalid workflow', {
          repo: repo.full_name,
          path: wf.path,
          errors: wf.result.errors,
        })
        continue
      }
      const w = wf.result.workflow
      const f = w.on.push
      if (!f) continue
      if (isBranch && !branchSelected(f, short)) continue
      if (isTag && !tagSelected(f, short)) continue
      if (isTag && f.branches && !f.tags) continue
      if (isBranch && f.tags && !f.branches) continue
      if (isBranch && !(await pathsSelected(f, git, u.oldSha, u.newSha))) continue
      const { run } = await createRun(ctx, {
        repo,
        workflow: w,
        workflowPath: wf.path,
        event: 'push',
        ref: u.ref,
        sha: u.newSha,
        headBranch: isBranch ? short : null,
        actor,
        payload: { before: u.oldSha, after: u.newSha, pusher: actor?.username ?? null },
      })
      created.push(run)
    }
  }

  for (const number of synchronized) {
    created.push(...(await triggerPullRequest(ctx, repo, number, 'synchronize', actor)))
  }
  return created
}

export async function triggerPullRequest(
  ctx: AppContext,
  repo: RepoWithOwner,
  number: number,
  action: 'opened' | 'synchronize' | 'reopened' | 'closed' | 'merged',
  actor: UserRow | null,
): Promise<WorkflowRunRow[]> {
  if (action === 'closed' || action === 'merged') return []
  const pr = await getPull(ctx, repo.id, number)
  if (!pr?.head_sha) return []
  const git = ctx.gitRepo(repo)
  const created: WorkflowRunRow[] = []
  let workflows: WorkflowFile[]
  try {
    workflows = await loadWorkflows(ctx, git, pr.head_sha)
  } catch {
    return []
  }
  for (const wf of workflows) {
    if (!wf.result.ok) continue
    const w = wf.result.workflow
    const f = w.on.pull_request
    if (!f) continue
    const types = f.types ?? ['opened', 'synchronize', 'reopened']
    if (!types.includes(action)) continue
    if (!branchSelected(f, pr.base_branch)) continue
    const { run } = await createRun(ctx, {
      repo,
      workflow: w,
      workflowPath: wf.path,
      event: 'pull_request',
      ref: `refs/pull/${pr.number}/head`,
      sha: pr.head_sha,
      headBranch: pr.head_branch,
      actor,
      pullNumber: pr.number,
      payload: {
        action,
        base: pr.base_branch,
        head: pr.head_branch,
        base_sha: pr.base_sha,
        title: pr.title,
      },
    })
    created.push(run)
  }
  return created
}

export async function dispatchWorkflow(
  ctx: AppContext,
  repo: RepoWithOwner,
  workflowPath: string,
  ref: string,
  actor: UserRow,
  inputs: Record<string, string> = {},
): Promise<WorkflowRunRow> {
  const git = ctx.gitRepo(repo)
  const sha = (await git.resolve(`refs/heads/${ref}`)) ?? (await git.resolve(ref))
  if (!sha) throw validation(`Unknown ref "${ref}"`)
  const buf = await git.readBlob(sha, workflowPath, 512 * 1024)
  if (!buf) throw validation(`Workflow ${workflowPath} not found at ${ref}`)
  const parsed = parseWorkflow(buf.toString('utf8'), workflowPath, {
    timeoutMinutes: ctx.config.defaultJobTimeoutMinutes,
  })
  if (!parsed.ok) throw validation(`Workflow is invalid: ${parsed.errors.join('; ')}`)
  const w: Workflow = parsed.workflow
  if (!w.on.workflow_dispatch)
    throw validation('This workflow does not declare on: workflow_dispatch')
  const resolvedInputs: Record<string, string> = {}
  for (const def of w.on.workflow_dispatch.inputs) {
    const v = inputs[def.name] ?? def.default
    if (def.required && !v) throw validation(`Input "${def.name}" is required`)
    if (def.type === 'choice' && def.options && v && !def.options.includes(v))
      throw validation(`Input "${def.name}" must be one of ${def.options.join(', ')}`)
    resolvedInputs[def.name] = v
  }
  // Inputs are exposed as INPUT_<NAME> env vars on every job.
  for (const j of w.jobs) {
    for (const [k, v] of Object.entries(resolvedInputs))
      j.definition.env[`INPUT_${k.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`] = v
  }
  const isBranch = await git.branchExists(ref)
  const { run } = await createRun(ctx, {
    repo,
    workflow: w,
    workflowPath,
    event: 'workflow_dispatch',
    ref: isBranch ? `refs/heads/${ref}` : ref,
    sha,
    headBranch: isBranch ? ref : null,
    actor,
    payload: { inputs: resolvedInputs },
  })
  return run
}

/** Wire CI into the app's event bus. Call once at startup. */
export function installCiTriggers(ctx: AppContext): void {
  ctx.events.on('refs:updated', async (payload) => {
    await onRefsUpdated(ctx, payload)
  })
  ctx.events.on('pull:updated', async ({ repo, number, action, actor }) => {
    if (action === 'opened' || action === 'reopened')
      await triggerPullRequest(ctx, repo, number, action, actor)
  })
}
