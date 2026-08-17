import type { MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { appendJobLog } from '../ci/logs.ts'
import { getJob } from '../ci/runs.ts'
import { finishJob, heartbeatJob, releaseJob, waitForJob } from '../ci/scheduler.ts'
import type { Ctx, Env } from '../http.ts'
import { badRequest, HttpError, unauthorized } from '../lib/errors.ts'
import {
  authenticateRunner,
  registerRunner,
  touchRunner,
  updateRunnerLabels,
} from '../services/runners.ts'
import type { Conclusion } from '../services/types.ts'

/**
 * Runner protocol (all JSON, bearer auth with the runner token except /register):
 *   POST /api/v1/runners/register            {registration_token, name, labels[], version, os, arch, hostname}
 *   GET  /api/v1/runners/me
 *   POST /api/v1/runners/jobs/request        long-poll → 204 or 200 {job...}
 *   POST /api/v1/runners/jobs/:id/logs       {content}
 *   POST /api/v1/runners/jobs/:id/heartbeat  {} → {cancel}
 *   POST /api/v1/runners/jobs/:id/complete   {conclusion, steps[]}
 */
export const runnerApi = new Hono<Env>()

const runnerAuth: MiddlewareHandler<Env> = async (c, next) => {
  const ctx = c.get('ctx')
  const header = c.req.header('authorization') ?? ''
  const token = header.replace(/^Bearer\s+/i, '').trim()
  if (!token) throw unauthorized('Runner token required')
  const runner = await authenticateRunner(ctx, token)
  if (!runner) throw unauthorized('Invalid runner token')
  c.set('runner', runner)
  await next()
}

runnerApi.post('/register', async (c) => {
  const ctx = c.get('ctx')
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
  const regToken = String(body.registration_token ?? '')
  if (!regToken) throw badRequest('registration_token is required')
  const labels = Array.isArray(body.labels) ? body.labels.map(String) : []
  const { runner, token } = await registerRunner(ctx, {
    registrationToken: regToken,
    name: String(body.name ?? 'runner'),
    labels,
    version: body.version ? String(body.version) : undefined,
    os: body.os ? String(body.os) : undefined,
    arch: body.arch ? String(body.arch) : undefined,
    hostname: body.hostname ? String(body.hostname) : undefined,
  })
  ctx.log.info('runner registered', {
    id: runner.id,
    name: runner.name,
    scope: runner.scope_kind,
    labels: runner.labels,
  })
  return c.json(
    {
      runner_id: runner.id,
      name: runner.name,
      labels: runner.labels,
      token,
      server_url: ctx.config.baseUrl,
    },
    201,
  )
})

runnerApi.use('/*', runnerAuth)

runnerApi.get('/me', async (c) => {
  const r = c.get('runner')
  return c.json({ id: r.id, name: r.name, labels: r.labels, scope: r.scope_kind, status: r.status })
})

runnerApi.post('/labels', async (c) => {
  const ctx = c.get('ctx')
  const r = c.get('runner')
  const body = (await c.req.json().catch(() => ({}))) as { labels?: unknown }
  if (!Array.isArray(body.labels)) throw badRequest('labels[] required')
  await updateRunnerLabels(ctx, r.id, body.labels.map(String))
  return c.json({ ok: true })
})

runnerApi.post('/jobs/request', async (c) => {
  const ctx = c.get('ctx')
  const runner = c.get('runner')
  await touchRunner(ctx, runner.id, 'online')
  const abort = new AbortController()
  const incoming = c.env.incoming
  incoming.on('close', () => abort.abort())
  const claimed = await waitForJob(ctx, runner, ctx.config.longPollSeconds * 1000, abort.signal)
  if (!claimed) return c.body(null, 204)
  if (incoming.destroyed || abort.signal.aborted) {
    // The runner went away while we were claiming; give the job back to the queue.
    await releaseJob(ctx, claimed.job)
    return c.body(null, 204)
  }
  const { job, run, repo, token, secrets } = claimed
  return c.json({
    job: {
      id: job.id,
      run_id: run.id,
      run_number: run.number,
      key: job.key,
      name: job.name,
      timeout_minutes: job.timeout_minutes,
      definition: job.definition,
      repo: {
        id: repo.id,
        full_name: repo.full_name,
        owner: repo.owner_name,
        name: repo.name,
        clone_url: `${ctx.config.baseUrl}/${repo.owner_name}/${repo.name}.git`,
        default_branch: repo.default_branch,
      },
      ref: run.ref,
      sha: run.sha,
      head_branch: run.head_branch,
      event: run.event,
      workflow_name: run.workflow_name,
      workflow_path: run.workflow_path,
      actor: run.actor_name ?? null,
      pull_number: run.pull_number,
      payload: run.payload,
      token,
      secrets,
      server_url: ctx.config.baseUrl,
      run_url: `${ctx.config.baseUrl}/${repo.owner_name}/${repo.name}/actions/runs/${run.number}`,
    },
  })
})

async function loadOwnJob(c: Ctx) {
  const ctx = c.get('ctx')
  const runner = c.get('runner')
  const id = Number(c.req.param('id'))
  const job = await getJob(ctx, id)
  if (!job || job.runner_id !== runner.id)
    throw new HttpError(404, 'Job not found or not assigned to this runner')
  return job
}

runnerApi.post('/jobs/:id/logs', async (c) => {
  const ctx = c.get('ctx')
  const job = await loadOwnJob(c)
  if (job.status !== 'in_progress') return c.json({ ok: false, reason: 'job not in progress' }, 409)
  const ct = c.req.header('content-type') ?? ''
  let content: string
  if (ct.includes('application/json')) {
    const body = (await c.req.json()) as { content?: string; lines?: string[] }
    content = body.content ?? (body.lines ? `${body.lines.join('\n')}\n` : '')
  } else {
    content = await c.req.text()
  }
  const r = await appendJobLog(ctx, job, content)
  return c.json({ ok: true, seq: r?.seq ?? null })
})

runnerApi.post('/jobs/:id/heartbeat', async (c) => {
  const ctx = c.get('ctx')
  const job = await loadOwnJob(c)
  if (job.status !== 'in_progress') return c.json({ cancel: true, reason: 'job not in progress' })
  const { cancel } = await heartbeatJob(ctx, job)
  return c.json({ cancel })
})

const CONCLUSIONS: Conclusion[] = ['success', 'failure', 'cancelled', 'skipped', 'timed_out']

runnerApi.post('/jobs/:id/complete', async (c) => {
  const ctx = c.get('ctx')
  const job = await loadOwnJob(c)
  const body = (await c.req.json().catch(() => ({}))) as { conclusion?: string; steps?: unknown[] }
  const conclusion = body.conclusion as Conclusion
  if (!CONCLUSIONS.includes(conclusion))
    throw badRequest(`conclusion must be one of ${CONCLUSIONS.join(', ')}`)
  if (job.status === 'completed') return c.json({ ok: true, already: true })
  await finishJob(ctx, job, conclusion, Array.isArray(body.steps) ? body.steps : undefined)
  await touchRunner(ctx, job.runner_id as number, 'online')
  ctx.log.info('job completed', { jobId: job.id, conclusion })
  return c.json({ ok: true })
})
