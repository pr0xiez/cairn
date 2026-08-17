import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readJobLog } from '../src/ci/logs.ts'
import { cancelRun, getRun, listJobs, listRuns } from '../src/ci/runs.ts'
import { reap } from '../src/ci/scheduler.ts'
import { RunnerClient } from '../src/runner/client.ts'
import { runLoop } from '../src/runner/loop.ts'
import { getRepoByPath } from '../src/services/repos.ts'
import { setSecret } from '../src/services/secrets.ts'
import type { RepoWithOwner } from '../src/services/types.ts'
import { authUrl, startTestServer, type TestServer, type TestUser } from './helpers.ts'

let t: TestServer
let alice: TestUser
let repo: RepoWithOwner
let work: string

const WORKFLOW = `
name: CI
on:
  push:
    branches: [main, 'feature/**']
  pull_request:
  workflow_dispatch:
    inputs:
      greeting: { default: hello }
env:
  GLOBAL: g1
jobs:
  test:
    runs-on: [self-hosted, linux]
    env: { JOBVAR: j1 }
    steps:
      - uses: actions/checkout@v4
      - name: Print env
        run: |
          echo "repo=$CAIRN_REPOSITORY sha=$CAIRN_SHA event=$CAIRN_EVENT_NAME global=$GLOBAL job=$JOBVAR step=$STEPVAR secret=$API_KEY input=$INPUT_GREETING"
          test -f README.md
        env: { STEPVAR: s1 }
      - name: Git works with the job token
        run: git ls-remote origin | grep -q refs/heads/main && echo "ls-remote ok"
  after:
    needs: test
    steps:
      - run: echo "downstream ran"
  never:
    if: false
    steps:
      - run: echo "never"
`

async function push(file: string, content: string, message: string, branch = 'main') {
  writeFileSync(path.join(work, file), content)
  await t.git(['add', '.'], work)
  await t.git(['commit', '-q', '-m', message], work)
  await t.git(
    ['push', '-q', authUrl(t.url, 'alice', alice.token, 'alice/ci.git'), `HEAD:${branch}`],
    work,
  )
}

async function registerRunner(name: string, labels: string[], scope: 'repo' | 'site' = 'repo') {
  const tok =
    scope === 'repo'
      ? await t.api('/api/v1/repos/alice/ci/actions/runners/registration-token', {
          token: alice.token,
          method: 'POST',
        })
      : await t.api('/api/v1/admin/runners/registration-token', {
          token: alice.token,
          method: 'POST',
        })
  expect(tok.status).toBe(201)
  const client = new RunnerClient(t.url, null)
  const reg = await client.register({
    registration_token: (tok.body as { token: string }).token,
    name,
    labels,
    version: 'test',
    os: 'linux',
    arch: 'x64',
    hostname: 'test',
  })
  return {
    url: t.url,
    token: reg.token,
    runnerId: reg.runner_id,
    name: reg.name,
    labels: reg.labels,
    workDir: path.join(t.dir, `runner-${name}`),
  }
}

beforeAll(async () => {
  t = await startTestServer()
  alice = await t.createUser('alice', { admin: true })
  await t.api('/api/v1/user/repos', { token: alice.token, body: { name: 'ci', private: true } })
  repo = (await getRepoByPath(t.ctx, 'alice', 'ci'))!
  await setSecret(t.ctx, { kind: 'repo', id: repo.id }, 'API_KEY', 's3cret', alice.user.id)
  work = path.join(t.dir, 'work')
  mkdirSync(path.join(work, '.cairn', 'workflows'), { recursive: true })
  await t.git(['init', '-q', '-b', 'main'], work)
  writeFileSync(path.join(work, '.cairn', 'workflows', 'ci.yml'), WORKFLOW)
  await push('README.md', '# ci\n', 'add workflow')
})
afterAll(async () => {
  await t.close()
})

describe('CI pipeline', () => {
  it('creates a run with queued/waiting/skipped jobs on push', async () => {
    const { items } = await listRuns(t.ctx, repo.id)
    expect(items).toHaveLength(1)
    const run = items[0]!
    expect(run.event).toBe('push')
    expect(run.status).toBe('queued')
    const jobs = await listJobs(t.ctx, run.id)
    const byKey = Object.fromEntries(jobs.map((j) => [j.key, j]))
    expect(byKey.test!.status).toBe('queued')
    expect(byKey.test!.runs_on).toEqual(['self-hosted', 'linux'])
    expect(byKey.after!.status).toBe('waiting')
    expect(byKey.never!.status).toBe('completed')
    expect(byKey.never!.conclusion).toBe('skipped')
  })

  it('does not hand jobs to runners whose labels do not match', async () => {
    const cfg = await registerRunner('windows-box', ['windows'])
    const client = new RunnerClient(cfg.url, cfg.token)
    expect(await client.requestJob()).toBeNull()
  })

  it('a matching runner executes the whole run, with env, secrets, checkout and dependencies', async () => {
    const cfg = await registerRunner('linux-box', ['linux'])
    await runLoop(cfg, { drain: true, logger: () => {}, heartbeatMs: 500 })
    const run = (await getRun(t.ctx, repo.id, 1))!
    expect(run.status).toBe('completed')
    expect(run.conclusion).toBe('success')
    const jobs = await listJobs(t.ctx, run.id)
    const test = jobs.find((j) => j.key === 'test')!
    expect(test.conclusion).toBe('success')
    expect(test.runner_name).toBe('linux-box')
    expect(test.step_results.map((s) => s.status)).toEqual(['success', 'success', 'success'])
    const log = await readJobLog(t.ctx, test)
    expect(log).toContain(
      `repo=alice/ci sha=${run.sha} event=push global=g1 job=j1 step=s1 secret=s3cret input=`,
    )
    expect(log).toContain('ls-remote ok')
    expect(log).toContain('HEAD is now at')
    // Log was archived to storage after completion.
    expect(test.log_storage_key).toBeTruthy()
    const after = jobs.find((j) => j.key === 'after')!
    expect(after.conclusion).toBe('success')
    expect(await readJobLog(t.ctx, after)).toContain('downstream ran')
    // Job token is revoked once the job completes.
    expect(test.job_token_hash).toBeNull()
  })

  it('exposes runs and jobs through the API and marks failures', async () => {
    writeFileSync(
      path.join(work, '.cairn', 'workflows', 'fail.yml'),
      'on: push\njobs:\n  boom:\n    steps:\n      - run: echo before && exit 3\n      - run: echo never-runs\n',
    )
    await push('x.txt', 'x\n', 'add failing workflow')
    const cfg = await registerRunner('linux-2', ['linux'])
    await runLoop(cfg, { drain: true, logger: () => {}, heartbeatMs: 500 })
    const runs = await t.api('/api/v1/repos/alice/ci/actions/runs', { token: alice.token })
    const list = (
      runs.body as { workflow_runs: { name: string; conclusion: string; run_number: number }[] }
    ).workflow_runs
    const fail = list.find((r) => r.name === 'fail')!
    expect(fail.conclusion).toBe('failure')
    const ci = list.find((r) => r.name === 'CI' && r.run_number !== 1)!
    expect(ci.conclusion).toBe('success')
    const jobs = await t.api(`/api/v1/repos/alice/ci/actions/runs/${fail.run_number}/jobs`, {
      token: alice.token,
    })
    const boom = (
      jobs.body as { jobs: { id: number; steps: { status: string; exitCode: number }[] }[] }
    ).jobs[0]!
    expect(boom.steps.map((s) => s.status)).toEqual(['failure', 'skipped'])
    expect(boom.steps[0]!.exitCode).toBe(3)
    const log = await t.api(`/api/v1/repos/alice/ci/actions/jobs/${boom.id}/logs`, {
      token: alice.token,
    })
    expect(String(log.body)).toContain('Process completed with exit code 3')
  })

  it('cancels a running job when requested', async () => {
    writeFileSync(
      path.join(work, '.cairn', 'workflows', 'slow.yml'),
      'on: push\njobs:\n  slow:\n    steps:\n      - run: echo started && sleep 30 && echo finished\n',
    )
    await push('y.txt', 'y\n', 'add slow workflow')
    const { items } = await listRuns(t.ctx, repo.id, { workflowPath: '.cairn/workflows/slow.yml' })
    const run = items[0]!
    const cfg = await registerRunner('linux-3', ['linux'])
    // Cancel once the job is in progress.
    const canceller = (async () => {
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 200))
        const jobs = await listJobs(t.ctx, run.id)
        if (jobs.some((j) => j.status === 'in_progress')) {
          await cancelRun(t.ctx, (await getRun(t.ctx, repo.id, run.number))!)
          return
        }
      }
    })()
    await runLoop(cfg, { drain: true, logger: () => {}, heartbeatMs: 300 })
    await canceller
    const done = (await getRun(t.ctx, repo.id, run.number))!
    // The other queued run (CI + fail from the push) may also have executed; check ours.
    expect(done.status).toBe('completed')
    expect(done.conclusion).toBe('cancelled')
    const jobs = await listJobs(t.ctx, run.id)
    expect(jobs[0]!.conclusion).toBe('cancelled')
    expect(await readJobLog(t.ctx, jobs[0]!)).toContain('started')
    // Drain any other queued jobs so later tests start clean, and drop the slow workflow.
    const cfg2 = await registerRunner('linux-4', ['linux'])
    await runLoop(cfg2, { drain: true, logger: () => {}, heartbeatMs: 500 })
    rmSync(path.join(work, '.cairn', 'workflows', 'slow.yml'))
    rmSync(path.join(work, '.cairn', 'workflows', 'fail.yml'))
  }, 60_000)

  it('dispatches workflows manually with inputs', async () => {
    const res = await t.api('/api/v1/repos/alice/ci/actions/workflows/ci.yml/dispatches', {
      token: alice.token,
      body: { ref: 'main', inputs: { greeting: 'howdy' } },
    })
    expect(res.status).toBe(201)
    const cfg = await registerRunner('linux-5', ['linux'])
    await runLoop(cfg, { drain: true, logger: () => {}, heartbeatMs: 500 })
    const run = (await getRun(t.ctx, repo.id, (res.body as { run_number: number }).run_number))!
    expect(run.event).toBe('workflow_dispatch')
    expect(run.conclusion).toBe('success')
    const jobs = await listJobs(t.ctx, run.id)
    expect(await readJobLog(t.ctx, jobs.find((j) => j.key === 'test')!)).toContain('input=howdy')
  })

  it('reaps jobs whose runner disappeared', async () => {
    writeFileSync(
      path.join(work, '.cairn', 'workflows', 'lost.yml'),
      'on: push\njobs:\n  lost:\n    steps:\n      - run: echo hi\n',
    )
    await push('z.txt', 'z\n', 'add lost workflow')
    const { items } = await listRuns(t.ctx, repo.id, { workflowPath: '.cairn/workflows/lost.yml' })
    const cfg = await registerRunner('ghost', ['linux'])
    const client = new RunnerClient(cfg.url, cfg.token)
    // Claim the job but never heartbeat or complete it.
    let claimed = await client.requestJob()
    while (claimed && claimed.workflow_path !== '.cairn/workflows/lost.yml') {
      await client.complete(claimed.id, 'success', [])
      claimed = await client.requestJob()
    }
    expect(claimed).not.toBeNull()
    // Backdate the heartbeat and reap.
    await t.ctx.db.query(
      "update jobs set heartbeat_at = now() - interval '10 minutes' where id = $1",
      [claimed!.id],
    )
    await reap(t.ctx)
    const run = (await getRun(t.ctx, repo.id, items[0]!.number))!
    expect(run.status).toBe('completed')
    expect(run.conclusion).toBe('failure')
    const jobs = await listJobs(t.ctx, run.id)
    expect(await readJobLog(t.ctx, jobs[0]!)).toContain('Runner stopped responding')
    // Runner shows offline after being silent.
    await t.ctx.db.query("update runners set last_seen_at = now() - interval '10 minutes'")
    await reap(t.ctx)
    const runners = await t.api('/api/v1/repos/alice/ci/actions/runners', { token: alice.token })
    expect((runners.body as { status: string }[]).every((r) => r.status === 'offline')).toBe(true)
  })

  it('site-wide runners can serve any repository and PR runs carry pull metadata', async () => {
    await t.git(['checkout', '-q', '-b', 'feature/pr'], work)
    await push('pr.txt', 'pr\n', 'pr change', 'feature/pr')
    const pr = await t.api('/api/v1/repos/alice/ci/pulls', {
      token: alice.token,
      body: { title: 'PR', base: 'main', head: 'feature/pr' },
    })
    expect(pr.status).toBe(201)
    const prRuns = (await listRuns(t.ctx, repo.id, { event: 'pull_request' })).items
    expect(prRuns.length).toBeGreaterThanOrEqual(1)
    expect(prRuns[0]!.pull_number).toBe((pr.body as { number: number }).number)
    expect(prRuns[0]!.ref).toBe(`refs/pull/${(pr.body as { number: number }).number}/head`)
    const cfg = await registerRunner('site-runner', ['linux'], 'site')
    await runLoop(cfg, { drain: true, logger: () => {}, heartbeatMs: 500 })
    const done = (await getRun(t.ctx, repo.id, prRuns[0]!.number))!
    expect(done.conclusion).toBe('success')
    const jobs = await listJobs(t.ctx, done.id)
    expect(await readJobLog(t.ctx, jobs.find((j) => j.key === 'test')!)).toContain(
      'event=pull_request',
    )
  })
})
