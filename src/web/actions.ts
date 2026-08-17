import { Hono } from 'hono'
import { html } from 'hono/html'
import { streamSSE } from 'hono/streaming'
import { assertPerm, requireUser, setFlash } from '../auth/middleware.ts'
import { readJobLog, readJobLogChunks } from '../ci/logs.ts'
import {
  cancelRun,
  getJob,
  getRun,
  listJobs,
  listRuns,
  listWorkflowPaths,
  rerun,
} from '../ci/runs.ts'
import { dispatchWorkflow, loadWorkflows } from '../ci/trigger.ts'
import type { Ctx, Env } from '../http.ts'
import { HttpError, notFound } from '../lib/errors.ts'
import { formatDuration } from '../lib/time.ts'
import { listRunnersForRepo } from '../services/runners.ts'
import type { JobRow, WorkflowRunRow } from '../services/types.ts'
import {
  csrfField,
  effectiveStatus,
  eventLabel,
  icons,
  jobStepList,
  logLines,
  paginator,
  runDuration,
  runTitle,
  shortSha,
  statusIcon,
  statusLabel,
  statusText,
  time,
  userLink,
} from './components.ts'
import { repoBase as base, encRef, repoPage } from './repo-shared.ts'

export const actionsRoutes = new Hono<Env>()

async function workflowSidebar(c: Ctx, current?: string) {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const b = base(repo)
  const known = await listWorkflowPaths(ctx, repo.id)
  const seen = new Map(known.map((k) => [k.workflow_path, k.workflow_name]))
  const sha = await git.resolve(repo.default_branch)
  const dispatchable = new Set<string>()
  if (sha) {
    for (const wf of await loadWorkflows(ctx, git, sha)) {
      if (wf.result.ok) {
        seen.set(wf.path, wf.result.workflow.name)
        if (wf.result.workflow.on.workflow_dispatch) dispatchable.add(wf.path)
      } else seen.set(wf.path, `${wf.path.split('/').pop()} (invalid)`)
    }
  }
  return html`<nav class="side-nav">
    <a class="${!current ? 'active' : ''}" href="${b}/actions">All workflows</a>
    ${[...seen.entries()].map(([p, name]) => html`<a class="${current === p ? 'active' : ''}" href="${b}/actions?workflow=${encodeURIComponent(p)}" title="${p}">${name}${dispatchable.has(p) ? ' ▸' : ''}</a>`)}
    <hr>
    <a href="${b}/actions/runners">${icons.server} Runners</a>
  </nav>`
}

function runRow(c: Ctx, r: WorkflowRunRow) {
  const b = base(c.get('repo'))
  return html`<div class="box-row run-row">${statusIcon(r)}<div class="grow"><a class="title" href="${b}/actions/runs/${r.number}">${runTitle(r)}</a><div class="meta"><span class="wf">${r.workflow_name}</span> #${r.number}: ${eventLabel(r)} by ${r.actor_name ?? 'system'} · <a class="mono" href="${b}/commit/${r.sha}">${shortSha(r.sha)}</a></div></div>
    <div class="right small muted">${r.head_branch ? html`<div>${icons.branch} ${r.head_branch}</div>` : ''}<div>${time(r.created_at)}${runDuration(r) ? html` · ${runDuration(r)}` : ''}</div></div></div>`
}

actionsRoutes.get('/', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const git = ctx.gitRepo(repo)
  const workflow = c.req.query('workflow') || undefined
  const branch = c.req.query('branch') || undefined
  const pageNo = Math.max(1, Number(c.req.query('page') ?? 1) || 1)
  const { items, total } = await listRuns(ctx, repo.id, {
    workflowPath: workflow,
    branch,
    page: pageNo,
    perPage: 25,
  })
  const b = base(repo)
  let dispatchForm = html``
  if (workflow && c.get('perm') !== 'read') {
    const sha = await git.resolve(repo.default_branch)
    const wf = sha
      ? (await loadWorkflows(ctx, git, sha)).find((w) => w.path === workflow)
      : undefined
    if (wf?.result.ok && wf.result.workflow.on.workflow_dispatch) {
      const inputs = wf.result.workflow.on.workflow_dispatch.inputs
      const branches = await git.listBranches()
      dispatchForm = html`<div class="box mb-2"><div class="box-header"><h3>Run workflow</h3><span class="spacer"></span><span class="muted small">This workflow has a <code>workflow_dispatch</code> trigger.</span></div><div class="box-body"><form method="post" action="${b}/actions/dispatch" class="flex wrap" style="align-items:flex-end">${csrfField(c.get('csrf'))}<input type="hidden" name="workflow" value="${workflow}">
        <div><label>Branch</label><select name="ref">${branches.map((x) => html`<option ${x.name === repo.default_branch ? 'selected' : ''}>${x.name}</option>`)}</select></div>
        ${inputs.map((i) => html`<div><label>${i.name}${i.required ? ' *' : ''}</label>${i.type === 'choice' ? html`<select name="input_${i.name}">${(i.options ?? []).map((o) => html`<option ${o === i.default ? 'selected' : ''}>${o}</option>`)}</select>` : i.type === 'boolean' ? html`<select name="input_${i.name}"><option value="true" ${i.default === 'true' ? 'selected' : ''}>true</option><option value="false" ${i.default !== 'true' ? 'selected' : ''}>false</option></select>` : html`<input type="text" name="input_${i.name}" value="${i.default}" placeholder="${i.description}">`}</div>`)}
        <button class="btn primary">Run workflow</button></form></div></div>`
    } else if (wf && !wf.result.ok) {
      dispatchForm = html`<div class="flash error"><strong>${wf.path} is invalid:</strong><ul>${wf.result.errors.map((e) => html`<li>${e}</li>`)}</ul></div>`
    }
  }
  const anyRunning = items.some((r) => r.status !== 'completed')
  const content = html`<div class="two-col left-nav">
    ${await workflowSidebar(c, workflow)}
    <div>
      ${dispatchForm}
      <div class="box">
        <div class="box-header"><h3>${workflow ? (items[0]?.workflow_name ?? workflow) : 'All workflows'}</h3><span class="spacer"></span><span class="muted small">${total} workflow run${total === 1 ? '' : 's'}</span></div>
        ${items.length ? items.map((r) => runRow(c, r)) : html`<div class="empty"><h3>No workflow runs yet</h3><p>Add a workflow file under <code>.cairn/workflows/</code> or <code>.github/workflows/</code> and push. <a href="/docs/workflows">Learn about the workflow syntax</a>.</p></div>`}
      </div>
      ${paginator(`${b}/actions?${workflow ? `workflow=${encodeURIComponent(workflow)}` : ''}`, pageNo, 25, total)}
    </div></div>`
  return repoPage(c, 'actions', 'Actions', content, { refreshMs: anyRunning ? 10000 : undefined })
})

actionsRoutes.post('/dispatch', requireUser, async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const body = await c.req.parseBody()
  const inputs: Record<string, string> = {}
  for (const [k, v] of Object.entries(body))
    if (k.startsWith('input_')) inputs[k.slice(6)] = String(v)
  try {
    const run = await dispatchWorkflow(
      ctx,
      repo,
      String(body.workflow ?? ''),
      String(body.ref ?? repo.default_branch),
      c.get('user')!,
      inputs,
    )
    setFlash(c, 'success', `Workflow run #${run.number} queued.`)
    return c.redirect(`${base(repo)}/actions/runs/${run.number}`)
  } catch (err) {
    if (err instanceof HttpError) {
      setFlash(c, 'error', err.message)
      return c.redirect(
        `${base(repo)}/actions?workflow=${encodeURIComponent(String(body.workflow ?? ''))}`,
      )
    }
    throw err
  }
})

async function loadRun(c: Ctx): Promise<{ run: WorkflowRunRow; jobs: JobRow[] }> {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const run = await getRun(ctx, repo.id, Number(c.req.param('number')))
  if (!run) throw notFound('Run not found')
  return { run, jobs: await listJobs(ctx, run.id) }
}

function runHeader(c: Ctx, run: WorkflowRunRow, jobs: JobRow[]) {
  const repo = c.get('repo')
  const b = base(repo)
  const canWrite = c.get('perm') !== 'read'
  return html`<div class="run-header">
    ${statusIcon(run)}<h1>${runTitle(run)} <span class="muted" style="font-weight:300">#${run.number}</span></h1>
    <span class="spacer"></span>
    ${canWrite && run.status !== 'completed' ? html`<form method="post" action="${b}/actions/runs/${run.number}/cancel" data-confirm="Cancel this run?">${csrfField(c.get('csrf'))}<button class="btn danger">Cancel run</button></form>` : ''}
    ${canWrite && run.status === 'completed' ? html`<form method="post" action="${b}/actions/runs/${run.number}/rerun">${csrfField(c.get('csrf'))}<button class="btn">Re-run all jobs</button></form>` : ''}
  </div>
  <div class="muted mb-2">${run.workflow_name} · <code>${run.workflow_path}</code> · triggered via <strong>${eventLabel(run)}</strong> ${run.actor_name ? html`by ${userLink(run.actor_name)}` : ''} ${time(run.created_at)}
    ${run.head_branch ? html` · ${icons.branch} <a href="${b}/tree/${encRef(run.head_branch)}">${run.head_branch}</a>` : ''} · <a class="mono" href="${b}/commit/${run.sha}">${shortSha(run.sha)}</a>
    ${run.pull_number ? html` · <a href="${b}/pulls/${run.pull_number}">#${run.pull_number}</a>` : ''}
    · ${statusText(run)} ${runDuration(run) ? html`in ${runDuration(run)}` : ''} · ${jobs.length} job${jobs.length === 1 ? '' : 's'}</div>`
}

actionsRoutes.get('/runs/:number{[0-9]+}', async (c) => {
  const { run, jobs } = await loadRun(c)
  const b = base(c.get('repo'))
  const content = html`${runHeader(c, run, jobs)}
    <div class="box"><div class="box-header"><h3>Jobs</h3></div>
      ${jobs.map(
        (
          j,
        ) => html`<div class="box-row">${statusIcon(j)}<div class="grow"><a href="${b}/actions/runs/${run.number}/jobs/${j.id}"><strong>${j.name}</strong></a><div class="meta">${statusLabel(effectiveStatus(j))}${j.runner_name ? html` on <strong>${j.runner_name}</strong>` : j.status === 'queued' ? html` · waiting for a runner with labels ${j.runs_on.map((l) => html`<code>${l}</code> `)}` : j.status === 'waiting' ? html` · waiting for ${j.needs.map((n) => html`<code>${n}</code> `)}` : ''}${j.started_at ? html` · ${formatDuration((j.completed_at ?? new Date()).getTime() - j.started_at.getTime())}` : ''}</div></div>
          <span class="muted small">${j.runs_on.join(', ')}</span></div>`,
      )}
    </div>
    ${jobs.some((j) => j.status === 'queued') ? html`<div class="help-block mt-2">Queued jobs wait for an online runner whose labels include every <code>runs-on</code> label. <a href="${b}/actions/runners">Manage runners</a>.</div>` : ''}`
  return repoPage(c, 'actions', `${runTitle(run)} #${run.number}`, content, {
    refreshMs: run.status !== 'completed' ? 5000 : undefined,
  })
})

actionsRoutes.get('/runs/:number{[0-9]+}/jobs/:jobId{[0-9]+}', async (c) => {
  const ctx = c.get('ctx')
  const { run, jobs } = await loadRun(c)
  const job = jobs.find((j) => j.id === Number(c.req.param('jobId')))
  if (!job) throw notFound('Job not found')
  const b = base(c.get('repo'))
  const log = await readJobLog(ctx, job)
  const live = job.status === 'in_progress' || job.status === 'queued' || job.status === 'waiting'
  const lastSeq = live ? ((await readJobLogChunks(ctx, job.id)).at(-1)?.seq ?? 0) : 0
  const content = html`${runHeader(c, run, jobs)}
    <div class="two-col left-nav">
      <div class="job-list box" style="padding:8px">${jobs.map((j) => html`<a class="${j.id === job.id ? 'active' : ''}" href="${b}/actions/runs/${run.number}/jobs/${j.id}">${statusIcon(j)} ${j.name}</a>`)}</div>
      <div>
        <div class="box mb-2"><div class="box-header">${statusIcon(job)}<h3>${job.name}</h3><span class="spacer"></span><span class="muted small">${job.runner_name ? html`runner <strong>${job.runner_name}</strong> · ` : ''}${statusLabel(effectiveStatus(job))}${job.started_at ? html` · ${formatDuration((job.completed_at ?? new Date()).getTime() - job.started_at.getTime())}` : ''}</span></div>${jobStepList(job)}</div>
        <div class="log-view" ${live ? html`data-log-stream="${b}/actions/runs/${run.number}/jobs/${job.id}/stream?after=${lastSeq}"` : ''}>${log ? logLines(log) : html`<div class="line muted">${job.status === 'queued' ? 'Waiting for a runner…' : job.status === 'waiting' ? 'Waiting for dependencies…' : job.status === 'in_progress' ? 'Waiting for output…' : 'No log output.'}</div>`}</div>
        <p class="small muted mt-1"><a href="${b}/actions/runs/${run.number}/jobs/${job.id}/log">View raw log</a></p>
      </div>
    </div>`
  return repoPage(c, 'actions', `${job.name} · ${runTitle(run)} #${run.number}`, content)
})

actionsRoutes.get('/runs/:number{[0-9]+}/jobs/:jobId{[0-9]+}/log', async (c) => {
  const ctx = c.get('ctx')
  const job = await getJob(ctx, Number(c.req.param('jobId')))
  if (!job || job.repo_id !== c.get('repo').id) throw notFound()
  return c.text(await readJobLog(ctx, job), 200, { 'content-type': 'text/plain; charset=utf-8' })
})

/** Server-sent events: log chunks as they arrive, then a `done` event when the job finishes. */
actionsRoutes.get('/runs/:number{[0-9]+}/jobs/:jobId{[0-9]+}/stream', async (c) => {
  const ctx = c.get('ctx')
  const job = await getJob(ctx, Number(c.req.param('jobId')))
  if (!job || job.repo_id !== c.get('repo').id) throw notFound()
  let after = Number(c.req.query('after') ?? 0) || 0
  return streamSSE(c, async (stream) => {
    let closed = false
    stream.onAbort(() => {
      closed = true
    })
    const send = async (content: string) => {
      await stream.writeSSE({ event: 'log', data: JSON.stringify({ content }) })
    }
    // Catch up first.
    for (const ch of await readJobLogChunks(ctx, job.id, after)) {
      after = Math.max(after, ch.seq)
      await send(ch.content)
    }
    let pending: Promise<void> = Promise.resolve()
    const offLog = ctx.events.on('job:log', (p) => {
      if (p.jobId !== job.id || p.seq <= after) return
      after = p.seq
      pending = pending.then(() => send(p.content)).catch(() => {})
    })
    let finished = false
    const offJob = ctx.events.on('job:update', (p) => {
      if (p.jobId === job.id) finished = true
    })
    const deadline = Date.now() + 6 * 3600 * 1000
    try {
      while (!closed && Date.now() < deadline) {
        const fresh = await getJob(ctx, job.id)
        if (!fresh || fresh.status === 'completed' || finished) {
          await pending
          // Flush anything that arrived between the last event and completion.
          for (const ch of await readJobLogChunks(ctx, job.id, after)) {
            after = ch.seq
            await send(ch.content)
          }
          await stream.writeSSE({
            event: 'done',
            data: JSON.stringify({ status: fresh?.status, conclusion: fresh?.conclusion }),
          })
          break
        }
        await stream.writeSSE({ event: 'ping', data: '' })
        await stream.sleep(3000)
      }
    } finally {
      offLog()
      offJob()
    }
  })
})

actionsRoutes.post('/runs/:number{[0-9]+}/cancel', requireUser, async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const { run } = await loadRun(c)
  await cancelRun(ctx, run)
  setFlash(c, 'info', `Cancellation requested for run #${run.number}.`)
  return c.redirect(`${base(c.get('repo'))}/actions/runs/${run.number}`)
})

actionsRoutes.post('/runs/:number{[0-9]+}/rerun', requireUser, async (c) => {
  assertPerm(c, 'write')
  const ctx = c.get('ctx')
  const { run } = await loadRun(c)
  const nr = await rerun(ctx, run, c.get('user'))
  setFlash(c, 'success', `Re-run queued as #${nr.number}.`)
  return c.redirect(`${base(c.get('repo'))}/actions/runs/${nr.number}`)
})

actionsRoutes.get('/runners', async (c) => {
  const ctx = c.get('ctx')
  const repo = c.get('repo')
  const runners = await listRunnersForRepo(ctx, repo)
  const b = base(repo)
  return repoPage(
    c,
    'actions',
    'Runners',
    html`<div class="two-col left-nav">${await workflowSidebar(c)}
      <div><div class="box"><div class="box-header"><h3>Runners available to this repository</h3><span class="spacer"></span>${c.get('perm') === 'admin' ? html`<a class="btn sm" href="${b}/settings/runners">Manage</a>` : ''}</div>
        ${runners.length ? runners.map((r) => html`<div class="box-row runner-row"><span class="dot ${r.status}"></span><div class="grow"><strong>${r.name}</strong> <span class="muted small">${r.scope_kind === 'site' ? 'site-wide' : r.scope_kind === 'owner' ? 'owner-level' : 'repository'}</span><div class="labels mt-1">${r.labels.map((l) => html`<span class="badge">${l}</span>`)}</div></div><span class="muted small">${r.status}${r.last_seen_at ? html` · seen ${time(r.last_seen_at)}` : ''}</span></div>`) : html`<div class="empty"><h3>No runners yet</h3><p>Repository admins can register self-hosted runners under <a href="${b}/settings/runners">Settings → Runners</a>.</p></div>`}
      </div></div></div>`,
  )
})
