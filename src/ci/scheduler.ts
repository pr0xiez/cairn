import type { AppContext } from '../context.ts'
import { newToken, sha256Hex } from '../lib/crypto.ts'
import { getRepoById } from '../services/repos.ts'
import { markStaleRunnersOffline, purgeExpiredRegistrationTokens } from '../services/runners.ts'
import { resolveSecretsForRepo } from '../services/secrets.ts'
import { purgeExpiredSessions } from '../services/sessions.ts'
import type { JobRow, RepoWithOwner, RunnerRow, WorkflowRunRow } from '../services/types.ts'
import { appendJobLog, archiveJobLog } from './logs.ts'
import { advanceRun, completeJob, getRunById } from './runs.ts'

export interface ClaimedJob {
  job: JobRow
  run: WorkflowRunRow
  repo: RepoWithOwner
  token: string
  secrets: Record<string, string>
}

/**
 * Atomically hand the oldest matching queued job to a runner. A job matches when its runs-on
 * labels are a subset of the runner's labels and the runner's scope covers the job's repo.
 */
export async function claimJob(ctx: AppContext, runner: RunnerRow): Promise<ClaimedJob | null> {
  const token = newToken('job')
  const scopeSql =
    runner.scope_kind === 'site'
      ? 'true'
      : runner.scope_kind === 'owner'
        ? 'r.owner_id = $3'
        : 'r.id = $3'
  const params: unknown[] = [runner.labels, runner.id]
  if (runner.scope_kind !== 'site') params.push(runner.scope_id)
  params.push(sha256Hex(token))
  const job = await ctx.db.tx(async (tx) => {
    const row = await tx.one<JobRow>(
      `with candidate as (
         select j.id from jobs j join repos r on r.id = j.repo_id
         where j.status = 'queued' and j.runs_on <@ $1::text[] and ${scopeSql}
         order by j.created_at, j.id limit 1 for update skip locked)
       update jobs set status = 'in_progress', runner_id = $2, assigned_at = now(), started_at = now(), heartbeat_at = now(),
         job_token_hash = $${params.length}, updated_at = now()
       where id = (select id from candidate) returning *`,
      params,
    )
    if (row)
      await tx.query(
        "update runners set status = 'busy', last_seen_at = now(), updated_at = now() where id = $1",
        [runner.id],
      )
    return row
  })
  if (!job) return null
  await advanceRun(ctx, job.run_id)
  const run = (await getRunById(ctx, job.run_id)) as WorkflowRunRow
  const repo = (await getRepoById(ctx, job.repo_id)) as RepoWithOwner
  const secrets = await resolveSecretsForRepo(ctx, repo)
  ctx.events.emit('job:update', { jobId: job.id, runId: job.run_id, repoId: job.repo_id })
  ctx.log.info('job assigned', { jobId: job.id, runner: runner.name, repo: repo.full_name })
  return { job, run, repo, token, secrets }
}

/** Wait up to `timeoutMs` for a job to become available for this runner. */
export async function waitForJob(
  ctx: AppContext,
  runner: RunnerRow,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ClaimedJob | null> {
  const first = await claimJob(ctx, runner)
  if (first) return first
  return new Promise((resolve) => {
    let done = false
    let inflight: Promise<ClaimedJob | null> | null = null
    let timer: NodeJS.Timeout
    let poll: NodeJS.Timeout
    const cleanup = () => {
      off()
      clearTimeout(timer)
      clearInterval(poll)
      signal?.removeEventListener('abort', onAbort)
    }
    // Never drop a claimed job on the floor: if a claim is in flight when we settle, wait for it.
    const settle = async (v: ClaimedJob | null) => {
      if (done) return
      done = true
      cleanup()
      if (inflight) {
        const late = await inflight.catch(() => null)
        if (late) {
          resolve(late)
          return
        }
      }
      resolve(v)
    }
    const attempt = () => {
      if (done || inflight) return
      inflight = claimJob(ctx, runner).catch((err) => {
        ctx.log.error('claimJob failed', { err })
        return null
      })
      void inflight.then((j) => {
        inflight = null
        if (j) void settle(j)
      })
    }
    const off = ctx.events.on('jobs:queued', () => attempt())
    const onAbort = () => void settle(null)
    signal?.addEventListener('abort', onAbort)
    timer = setTimeout(() => void settle(null), timeoutMs)
    // Safety net poll for multi-process deployments where the in-memory event never fires.
    poll = setInterval(attempt, 5000)
  })
}

/** Put a claimed-but-undeliverable job back in the queue (e.g. the runner disconnected mid-claim). */
export async function releaseJob(ctx: AppContext, job: JobRow): Promise<void> {
  await ctx.db.query(
    `update jobs set status = 'queued', runner_id = null, assigned_at = null, started_at = null, heartbeat_at = null,
       job_token_hash = null, updated_at = now() where id = $1 and status = 'in_progress'`,
    [job.id],
  )
  ctx.events.emit('jobs:queued', { repoId: job.repo_id, jobIds: [job.id] })
  ctx.events.emit('job:update', { jobId: job.id, runId: job.run_id, repoId: job.repo_id })
}

export async function heartbeatJob(ctx: AppContext, job: JobRow): Promise<{ cancel: boolean }> {
  const row = await ctx.db.one<{ cancel_requested: boolean }>(
    "update jobs set heartbeat_at = now() where id = $1 and status = 'in_progress' returning cancel_requested",
    [job.id],
  )
  if (job.runner_id)
    await ctx.db.query('update runners set last_seen_at = now() where id = $1', [job.runner_id])
  return { cancel: row?.cancel_requested ?? true }
}

export async function finishJob(
  ctx: AppContext,
  job: JobRow,
  conclusion: JobRow['conclusion'] & string,
  stepResults?: unknown[],
): Promise<void> {
  const done = await completeJob(ctx, job.id, conclusion, stepResults)
  if (!done) return
  await advanceRun(ctx, job.run_id)
  ctx.events.emit('job:update', { jobId: job.id, runId: job.run_id, repoId: job.repo_id })
  // Archive the log out-of-band; failures keep it in the DB.
  archiveJobLog(ctx, done).catch((err) =>
    ctx.log.error('log archive failed', { jobId: job.id, err }),
  )
}

/** Periodic housekeeping: lost runners, timeouts, expired tokens/sessions. */
export async function reap(ctx: AppContext): Promise<void> {
  const cfg = ctx.config
  // Jobs whose runner stopped heartbeating.
  const lost = await ctx.db.many<JobRow>(
    `select * from jobs where status = 'in_progress' and heartbeat_at < now() - ($1::int * interval '1 second')`,
    [cfg.jobHeartbeatTimeoutSeconds],
  )
  for (const j of lost) {
    await appendJobLog(ctx, j, `\n##[error] Runner stopped responding; marking job as failed.\n`)
    await finishJob(ctx, j, 'failure')
    ctx.log.warn('job lost (no heartbeat)', { jobId: j.id })
  }
  // Jobs past their timeout: ask the runner to stop, then hard-fail if it doesn't.
  const overdue = await ctx.db.many<JobRow>(
    `select * from jobs where status = 'in_progress' and started_at < now() - (timeout_minutes * interval '1 minute')`,
  )
  for (const j of overdue) {
    const graceOver =
      j.started_at && Date.now() - j.started_at.getTime() > (j.timeout_minutes + 2) * 60_000
    if (!j.cancel_requested) {
      await ctx.db.query(
        'update jobs set cancel_requested = true, updated_at = now() where id = $1',
        [j.id],
      )
      await appendJobLog(
        ctx,
        j,
        `\n##[error] Job exceeded its ${j.timeout_minutes} minute timeout; cancelling.\n`,
      )
    }
    if (graceOver) await finishJob(ctx, j, 'timed_out')
  }
  // Cancelled-but-unassigned queued jobs are handled by cancelRun. Runners gone quiet:
  await markStaleRunnersOffline(ctx, cfg.runnerOfflineSeconds)
  await purgeExpiredRegistrationTokens(ctx)
  await purgeExpiredSessions(ctx)
}

export function startReaper(ctx: AppContext, intervalMs = 15_000): () => void {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      await reap(ctx)
    } catch (err) {
      ctx.log.error('reaper tick failed', { err })
    } finally {
      running = false
    }
  }
  const t = setInterval(tick, intervalMs)
  t.unref()
  return () => clearInterval(t)
}
