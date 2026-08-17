#!/usr/bin/env node
/**
 * End-to-end smoke test: boots a Cairn server on a random port with an in-memory database,
 * creates a user + repo, pushes a workflow over git HTTP, registers a runner, executes the
 * run, opens and merges a PR, and prints a summary. Exit code 0 = healthy.
 *
 *   node scripts/smoke.ts
 */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { serve } from '@hono/node-server'
import { createApp } from '../src/app.ts'
import { readJobLog } from '../src/ci/logs.ts'
import { getRun, listJobs, listRuns } from '../src/ci/runs.ts'
import { loadConfig } from '../src/config.ts'
import { createContext } from '../src/context.ts'
import { silentLogger } from '../src/lib/log.ts'
import { RunnerClient } from '../src/runner/client.ts'
import { runLoop } from '../src/runner/loop.ts'
import { createPull, getPull, mergePull } from '../src/services/pulls.ts'
import { createRepo, getRepoByPath } from '../src/services/repos.ts'
import { createRegistrationToken } from '../src/services/runners.ts'
import { createAccessToken } from '../src/services/tokens.ts'
import { createUser } from '../src/services/users.ts'

const exec = promisify(execFile)
const step = (msg: string) => process.stdout.write(`▸ ${msg}\n`)
const ok = (msg: string) => process.stdout.write(`  ✓ ${msg}\n`)
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    process.stderr.write(`  ✗ ${msg}\n`)
    process.exit(1)
  }
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'cairn-smoke-'))
const config = loadConfig({
  CAIRN_DATA_DIR: dir,
  CAIRN_SECRET_KEY: 'smoke'.repeat(13),
  CAIRN_REQUEST_LOG: '0',
  CAIRN_LONG_POLL_SECONDS: '2',
})
const ctx = await createContext({ config, memoryDb: true, log: silentLogger })
const server = serve({ fetch: createApp(ctx).fetch, port: 0, hostname: '127.0.0.1' })
await new Promise<void>((r) => server.once('listening', () => r()))
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
config.baseUrl = url
step(`server up at ${url} (db=${ctx.db.kind}, storage=${ctx.storage.kind})`)

try {
  const user = await createUser(ctx, {
    username: 'smoke',
    email: 'smoke@example.com',
    password: 'smokepass1',
    isAdmin: true,
  })
  const { token } = await createAccessToken(ctx, user.id, 'smoke')
  const repo = await createRepo(ctx, { ownerId: user.id, name: 'demo', isPrivate: true })
  ok(`user + repo created (${repo.full_name})`)

  const gitHome = path.join(dir, 'home')
  mkdirSync(gitHome)
  writeFileSync(
    path.join(gitHome, '.gitconfig'),
    '[user]\n\tname = Smoke\n\temail = smoke@example.com\n',
  )
  const env = { ...process.env, HOME: gitHome, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
  const git = (args: string[], cwd: string) => exec('git', args, { cwd, env })
  const work = path.join(dir, 'work')
  mkdirSync(path.join(work, '.cairn', 'workflows'), { recursive: true })
  await git(['init', '-q', '-b', 'main'], work)
  writeFileSync(
    path.join(work, '.cairn', 'workflows', 'ci.yml'),
    'name: CI\non: [push, pull_request]\njobs:\n  test:\n    steps:\n      - run: echo "hello from $CAIRN_REPOSITORY"\n      - run: test -f README.md\n',
  )
  writeFileSync(path.join(work, 'README.md'), '# demo\n')
  await git(['add', '.'], work)
  await git(['commit', '-q', '-m', 'init'], work)
  const remote = `${url.replace('://', `://smoke:${token}@`)}/smoke/demo.git`
  await git(['push', '-q', remote, 'main'], work)
  ok('pushed over smart HTTP with a personal access token')

  const runs = await listRuns(ctx, repo.id)
  assert(runs.items.length === 1 && runs.items[0]!.event === 'push', 'push created a workflow run')
  ok('push workflow run queued')

  const reg = await createRegistrationToken(ctx, { kind: 'repo', id: repo.id }, user.id)
  const registered = await new RunnerClient(url, null).register({
    registration_token: reg.token,
    name: 'smoke-runner',
    labels: ['linux'],
    version: 'smoke',
    os: 'linux',
    arch: 'x64',
    hostname: os.hostname(),
  })
  ok('runner registered')
  await runLoop(
    {
      url,
      token: registered.token,
      runnerId: registered.runner_id,
      name: registered.name,
      labels: registered.labels,
      workDir: path.join(dir, 'runner'),
    },
    { drain: true, logger: () => {}, heartbeatMs: 500 },
  )
  const run = (await getRun(ctx, repo.id, 1))!
  assert(
    run.status === 'completed' && run.conclusion === 'success',
    `run completed successfully (got ${run.status}/${run.conclusion})`,
  )
  const jobs = await listJobs(ctx, run.id)
  const log = await readJobLog(ctx, jobs[0]!)
  assert(log.includes('hello from smoke/demo'), 'job log contains step output')
  ok('runner executed the job; log captured and archived')

  await git(['checkout', '-q', '-b', 'feature'], work)
  writeFileSync(path.join(work, 'feature.txt'), 'yes\n')
  await git(['add', '.'], work)
  await git(['commit', '-q', '-m', 'feature'], work)
  await git(['push', '-q', remote, 'feature'], work)
  const fresh = (await getRepoByPath(ctx, 'smoke', 'demo'))!
  const pr = await createPull(ctx, fresh, {
    title: 'Feature',
    base: 'main',
    head: 'feature',
    author: user,
  })
  const prRuns = (await listRuns(ctx, repo.id, { event: 'pull_request' })).items
  assert(prRuns.length === 1, 'pull_request run created')
  const merged = await mergePull(ctx, fresh, pr, user, 'merge')
  assert(merged.ok, 'PR merged')
  const after = (await getPull(ctx, repo.id, pr.number))!
  assert(after.merged_at, 'PR marked merged')
  ok(`PR #${pr.number} opened, CI triggered, merged as ${merged.ok ? merged.sha.slice(0, 7) : '?'}`)

  const health = await fetch(`${url}/readyz`)
  assert(health.ok, 'readiness endpoint healthy')
  process.stdout.write('\nSmoke test passed.\n')
} finally {
  ;(server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.()
  server.close()
  await ctx.close()
  rmSync(dir, { recursive: true, force: true })
}
