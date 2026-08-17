import type { AppContext } from '../context.ts'
import type { Queryable } from '../db/index.ts'
import type {
  Conclusion,
  JobRow,
  RepoWithOwner,
  UserRow,
  WorkflowRunRow,
} from '../services/types.ts'
import type { Workflow } from './workflow.ts'

const RUN_SELECT =
  'select r.*, u.username as actor_name from workflow_runs r left join users u on u.id = r.actor_id'
const JOB_SELECT =
  'select j.*, rn.name as runner_name from jobs j left join runners rn on rn.id = j.runner_id'

export interface CreateRunInput {
  repo: RepoWithOwner
  workflow: Workflow
  workflowPath: string
  event: 'push' | 'pull_request' | 'workflow_dispatch'
  ref: string
  sha: string
  headBranch: string | null
  actor: UserRow | null
  pullNumber?: number | null
  payload?: Record<string, unknown>
}

export async function createRun(
  ctx: AppContext,
  input: CreateRunInput,
): Promise<{ run: WorkflowRunRow; jobs: JobRow[] }> {
  const { run, jobs } = await ctx.db.tx(async (tx) => {
    const num = await tx.one<{ n: number }>(
      'update repos set next_run_number = next_run_number + 1 where id = $1 returning next_run_number - 1 as n',
      [input.repo.id],
    )
    const run = await tx.one<WorkflowRunRow>(
      `insert into workflow_runs (repo_id, number, workflow_path, workflow_name, event, ref, sha, head_branch, actor_id, pull_number, payload)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
      [
        input.repo.id,
        num!.n,
        input.workflowPath,
        input.workflow.name,
        input.event,
        input.ref,
        input.sha,
        input.headBranch,
        input.actor?.id ?? null,
        input.pullNumber ?? null,
        JSON.stringify(input.payload ?? {}),
      ],
    )
    const jobs: JobRow[] = []
    for (const j of input.workflow.jobs) {
      const definition = { ...j.definition, env: { ...input.workflow.env, ...j.definition.env } }
      const status =
        j.condition === 'never' ? 'completed' : j.needs.length > 0 ? 'waiting' : 'queued'
      const conclusion: Conclusion | null = j.condition === 'never' ? 'skipped' : null
      const job = await tx.one<JobRow>(
        `insert into jobs (run_id, repo_id, key, name, runs_on, needs, status, conclusion, definition, timeout_minutes, completed_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, case when $7 = 'completed' then now() else null end) returning *`,
        [
          run!.id,
          input.repo.id,
          j.key,
          j.name,
          j.runsOn,
          j.needs,
          status,
          conclusion,
          JSON.stringify(definition),
          j.timeoutMinutes ?? 60,
        ],
      )
      jobs.push(job as JobRow)
    }
    return { run: run as WorkflowRunRow, jobs }
  })
  // Resolve any waiting jobs whose needs are already terminal (e.g. all skipped) and finish trivially-complete runs.
  await advanceRun(ctx, run.id)
  const queued = jobs.filter((j) => j.status === 'queued').map((j) => j.id)
  if (queued.length) ctx.events.emit('jobs:queued', { repoId: input.repo.id, jobIds: queued })
  ctx.events.emit('run:update', { runId: run.id, repoId: input.repo.id })
  return { run, jobs }
}

export async function getRun(
  ctx: AppContext,
  repoId: number,
  number: number,
): Promise<WorkflowRunRow | null> {
  return ctx.db.one<WorkflowRunRow>(`${RUN_SELECT} where r.repo_id = $1 and r.number = $2`, [
    repoId,
    number,
  ])
}

export async function getRunById(ctx: AppContext, id: number): Promise<WorkflowRunRow | null> {
  return ctx.db.one<WorkflowRunRow>(`${RUN_SELECT} where r.id = $1`, [id])
}

export interface ListRunsOptions {
  workflowPath?: string
  branch?: string
  event?: string
  status?: string
  page?: number
  perPage?: number
}

export async function listRuns(
  ctx: AppContext,
  repoId: number,
  opts: ListRunsOptions = {},
): Promise<{ items: WorkflowRunRow[]; total: number }> {
  const where = ['r.repo_id = $1']
  const params: unknown[] = [repoId]
  const add = (sql: string, v: unknown) => {
    params.push(v)
    where.push(sql.replace('?', `$${params.length}`))
  }
  if (opts.workflowPath) add('r.workflow_path = ?', opts.workflowPath)
  if (opts.branch) add('r.head_branch = ?', opts.branch)
  if (opts.event) add('r.event = ?', opts.event)
  if (opts.status) add('r.status = ?', opts.status)
  const total = await ctx.db.one<{ n: number }>(
    `select count(*)::int as n from workflow_runs r where ${where.join(' and ')}`,
    params,
  )
  const perPage = Math.min(Math.max(opts.perPage ?? 25, 1), 100)
  const page = Math.max(opts.page ?? 1, 1)
  params.push(perPage, (page - 1) * perPage)
  const items = await ctx.db.many<WorkflowRunRow>(
    `${RUN_SELECT} where ${where.join(' and ')} order by r.id desc limit $${params.length - 1} offset $${params.length}`,
    params,
  )
  return { items, total: total?.n ?? 0 }
}

export async function listRunsForSha(
  ctx: AppContext,
  repoId: number,
  sha: string,
): Promise<WorkflowRunRow[]> {
  return ctx.db.many<WorkflowRunRow>(
    `${RUN_SELECT} where r.repo_id = $1 and r.sha = $2 order by r.id desc`,
    [repoId, sha],
  )
}

/** Latest run per (workflow, sha) — what a PR's checks section shows. */
export async function latestRunsForSha(
  ctx: AppContext,
  repoId: number,
  sha: string,
): Promise<WorkflowRunRow[]> {
  const all = await listRunsForSha(ctx, repoId, sha)
  const seen = new Set<string>()
  const out: WorkflowRunRow[] = []
  for (const r of all) {
    if (seen.has(r.workflow_path)) continue
    seen.add(r.workflow_path)
    out.push(r)
  }
  return out
}

export async function listRecentRunsForUser(
  ctx: AppContext,
  userId: number,
  limit = 20,
): Promise<(WorkflowRunRow & { repo_full_name: string })[]> {
  return ctx.db.many(
    `${RUN_SELECT.replace('select r.*', "select r.*, (o.username || '/' || rp.name) as repo_full_name")}
     join repos rp on rp.id = r.repo_id join users o on o.id = rp.owner_id
     where rp.owner_id = $1 or exists (select 1 from collaborators c where c.repo_id = rp.id and c.user_id = $1)
        or exists (select 1 from org_members m where m.org_id = rp.owner_id and m.user_id = $1)
     order by r.id desc limit $2`,
    [userId, limit],
  )
}

export async function listJobs(ctx: AppContext, runId: number): Promise<JobRow[]> {
  return ctx.db.many<JobRow>(`${JOB_SELECT} where j.run_id = $1 order by j.id`, [runId])
}

export async function getJob(ctx: AppContext, jobId: number): Promise<JobRow | null> {
  return ctx.db.one<JobRow>(`${JOB_SELECT} where j.id = $1`, [jobId])
}

export async function listWorkflowPaths(
  ctx: AppContext,
  repoId: number,
): Promise<{ workflow_path: string; workflow_name: string }[]> {
  return ctx.db.many(
    `select distinct on (workflow_path) workflow_path, workflow_name from workflow_runs where repo_id = $1 order by workflow_path, id desc`,
    [repoId],
  )
}

/**
 * Re-evaluate a run after a job changed: release waiting jobs whose needs succeeded, skip jobs whose
 * needs failed, and finish the run when every job is terminal.
 */
export async function advanceRun(ctx: AppContext, runId: number): Promise<void> {
  const newlyQueued: number[] = []
  const repoId = await ctx.db.tx(async (tx) => {
    const jobs = await tx.many<JobRow>(
      'select * from jobs where run_id = $1 order by id for update',
      [runId],
    )
    const byKey = new Map(jobs.map((j) => [j.key, j]))
    let changed = true
    while (changed) {
      changed = false
      for (const j of jobs) {
        if (j.status !== 'waiting') continue
        const deps = j.needs.map((k) => byKey.get(k)).filter((d): d is JobRow => !!d)
        if (deps.some((d) => d.status !== 'completed')) continue
        if (deps.every((d) => d.conclusion === 'success')) {
          await tx.query("update jobs set status = 'queued', updated_at = now() where id = $1", [
            j.id,
          ])
          j.status = 'queued'
          newlyQueued.push(j.id)
        } else {
          await tx.query(
            "update jobs set status = 'completed', conclusion = 'skipped', completed_at = now(), updated_at = now() where id = $1",
            [j.id],
          )
          j.status = 'completed'
          j.conclusion = 'skipped'
        }
        changed = true
      }
    }
    const run = await tx.one<WorkflowRunRow>(
      'select * from workflow_runs where id = $1 for update',
      [runId],
    )
    if (!run) return null
    const allDone = jobs.every((j) => j.status === 'completed')
    const anyStarted = jobs.some(
      (j) => j.status === 'in_progress' || (j.status === 'completed' && j.conclusion !== 'skipped'),
    )
    if (allDone && run.status !== 'completed') {
      const conclusion = runConclusion(jobs)
      await tx.query(
        `update workflow_runs set status = 'completed', conclusion = $2, completed_at = now(), started_at = coalesce(started_at, now()), updated_at = now() where id = $1`,
        [runId, conclusion],
      )
    } else if (!allDone && anyStarted && run.status === 'queued') {
      await tx.query(
        `update workflow_runs set status = 'in_progress', started_at = coalesce(started_at, now()), updated_at = now() where id = $1`,
        [runId],
      )
    }
    return run.repo_id
  })
  if (repoId === null) return
  if (newlyQueued.length) ctx.events.emit('jobs:queued', { repoId, jobIds: newlyQueued })
  ctx.events.emit('run:update', { runId, repoId })
}

export function runConclusion(jobs: Pick<JobRow, 'conclusion'>[]): Conclusion {
  const c = jobs.map((j) => j.conclusion)
  if (c.includes('cancelled')) return 'cancelled'
  if (c.includes('timed_out')) return 'failure'
  if (c.includes('failure')) return 'failure'
  if (c.every((x) => x === 'skipped')) return 'skipped'
  return 'success'
}

export async function completeJob(
  ctx: AppContext,
  jobId: number,
  conclusion: Conclusion,
  stepResults?: unknown[],
  q: Queryable = ctx.db,
): Promise<JobRow | null> {
  const row = await q.one<JobRow>(
    `update jobs set status = 'completed', conclusion = $2, step_results = coalesce($3, step_results), completed_at = now(),
       started_at = coalesce(started_at, now()), updated_at = now(), job_token_hash = null
     where id = $1 and status <> 'completed' returning *`,
    [jobId, conclusion, stepResults ? JSON.stringify(stepResults) : null],
  )
  if (!row) return null
  if (row.runner_id)
    await q.query(
      "update runners set status = 'online', updated_at = now() where id = $1 and status = 'busy'",
      [row.runner_id],
    )
  return row
}

export async function cancelRun(ctx: AppContext, run: WorkflowRunRow): Promise<void> {
  const jobs = await listJobs(ctx, run.id)
  for (const j of jobs) {
    if (j.status === 'queued' || j.status === 'waiting') {
      await completeJob(ctx, j.id, 'cancelled')
      ctx.events.emit('job:update', { jobId: j.id, runId: run.id, repoId: run.repo_id })
    } else if (j.status === 'in_progress') {
      await ctx.db.query(
        'update jobs set cancel_requested = true, updated_at = now() where id = $1',
        [j.id],
      )
    }
  }
  await advanceRun(ctx, run.id)
}

/** Re-run: clone the run's jobs into a fresh run with the same workflow definition. */
export async function rerun(
  ctx: AppContext,
  run: WorkflowRunRow,
  actor: UserRow | null,
): Promise<WorkflowRunRow> {
  const jobs = await listJobs(ctx, run.id)
  const repo = await ctx.db.one<{ id: number }>('select id from repos where id = $1', [run.repo_id])
  if (!repo) throw new Error('repo missing')
  const created = await ctx.db.tx(async (tx) => {
    const num = await tx.one<{ n: number }>(
      'update repos set next_run_number = next_run_number + 1 where id = $1 returning next_run_number - 1 as n',
      [run.repo_id],
    )
    const nr = await tx.one<WorkflowRunRow>(
      `insert into workflow_runs (repo_id, number, workflow_path, workflow_name, event, ref, sha, head_branch, actor_id, pull_number, payload)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
      [
        run.repo_id,
        num!.n,
        run.workflow_path,
        run.workflow_name,
        run.event,
        run.ref,
        run.sha,
        run.head_branch,
        actor?.id ?? null,
        run.pull_number,
        JSON.stringify({ ...run.payload, rerun_of: run.number }),
      ],
    )
    for (const j of jobs) {
      const status = j.needs.length > 0 ? 'waiting' : 'queued'
      await tx.query(
        `insert into jobs (run_id, repo_id, key, name, runs_on, needs, status, definition, timeout_minutes) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          nr!.id,
          run.repo_id,
          j.key,
          j.name,
          j.runs_on,
          j.needs,
          status,
          JSON.stringify(j.definition),
          j.timeout_minutes,
        ],
      )
    }
    return nr as WorkflowRunRow
  })
  await advanceRun(ctx, created.id)
  const queued = await ctx.db.many<{ id: number }>(
    "select id from jobs where run_id = $1 and status = 'queued'",
    [created.id],
  )
  if (queued.length)
    ctx.events.emit('jobs:queued', { repoId: run.repo_id, jobIds: queued.map((q) => q.id) })
  return created
}

export async function ciStats(ctx: AppContext): Promise<Record<string, number>> {
  const rows = await ctx.db.many<{ k: string; n: number }>(`
    select 'jobs_' || status as k, count(*)::int as n from jobs group by status
    union all select 'runners_' || status, count(*)::int from runners group by status
    union all select 'runs_' || status, count(*)::int from workflow_runs group by status`)
  return Object.fromEntries(rows.map((r) => [r.k, r.n]))
}
