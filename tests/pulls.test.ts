import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listRuns } from '../src/ci/runs.ts'
import { getPull } from '../src/services/pulls.ts'
import { getRepoByPath } from '../src/services/repos.ts'
import type { RepoWithOwner } from '../src/services/types.ts'
import { authUrl, startTestServer, type TestServer, type TestUser } from './helpers.ts'

let t: TestServer
let alice: TestUser
let bob: TestUser
let repo: RepoWithOwner
let work: string
let url: string

async function commit(file: string, content: string, msg: string) {
  writeFileSync(path.join(work, file), content)
  await t.git(['add', '.'], work)
  await t.git(['commit', '-q', '-m', msg], work)
}

beforeAll(async () => {
  t = await startTestServer()
  alice = await t.createUser('alice')
  bob = await t.createUser('bob')
  await t.api('/api/v1/user/repos', {
    token: alice.token,
    body: { name: 'prs', private: true, auto_init: true },
  })
  repo = (await getRepoByPath(t.ctx, 'alice', 'prs'))!
  url = authUrl(t.url, 'alice', alice.token, 'alice/prs.git')
  work = path.join(t.dir, 'work')
  mkdirSync(work)
  await t.git(['clone', '-q', url, work])
  mkdirSync(path.join(work, '.cairn', 'workflows'), { recursive: true })
  writeFileSync(
    path.join(work, '.cairn', 'workflows', 'ci.yml'),
    'on: [push, pull_request]\njobs:\n  j:\n    steps: [{ run: echo hi }]\n',
  )
  await commit('base.txt', 'base\n', 'workflow + base')
  await t.git(['push', '-q', 'origin', 'main'], work)
})
afterAll(async () => {
  await t.close()
})

describe('pull requests', () => {
  it('opens, lists, updates and merges a PR (merge commit)', async () => {
    await t.git(['checkout', '-q', '-b', 'feat-1'], work)
    await commit('f1.txt', 'one\n', 'feature one')
    await t.git(['push', '-q', 'origin', 'feat-1'], work)
    const created = await t.api('/api/v1/repos/alice/prs/pulls', {
      token: alice.token,
      body: { title: 'Feature one', body: 'desc', head: 'feat-1', base: 'main' },
    })
    expect(created.status).toBe(201)
    const pr = created.body as { number: number; state: string; head: { sha: string } }
    expect(pr.state).toBe('open')

    // Duplicate PR for the same branches is rejected.
    const dup = await t.api('/api/v1/repos/alice/prs/pulls', {
      token: alice.token,
      body: { title: 'again', head: 'feat-1', base: 'main' },
    })
    expect(dup.status).toBe(409)

    // A pull_request run was created for the head sha.
    const prRuns = (await listRuns(t.ctx, repo.id, { event: 'pull_request' })).items
    expect(prRuns.some((r) => r.pull_number === pr.number && r.sha === pr.head.sha)).toBe(true)

    // Pushing more commits to the head branch synchronizes the PR and triggers another run.
    await commit('f1b.txt', 'two\n', 'feature one, part two')
    await t.git(['push', '-q', 'origin', 'feat-1'], work)
    const newSha = (await t.git(['rev-parse', 'HEAD'], work)).trim()
    const synced = (await getPull(t.ctx, repo.id, pr.number))!
    expect(synced.head_sha).toBe(newSha)
    const prRuns2 = (await listRuns(t.ctx, repo.id, { event: 'pull_request' })).items
    expect(prRuns2.filter((r) => r.pull_number === pr.number)).toHaveLength(2)

    // Details include commits ahead.
    const detail = await t.api(`/api/v1/repos/alice/prs/pulls/${pr.number}`, { token: alice.token })
    expect((detail.body as { commits: number }).commits).toBe(2)

    // Merge.
    const merged = await t.api(`/api/v1/repos/alice/prs/pulls/${pr.number}/merge`, {
      token: alice.token,
      body: { merge_method: 'merge' },
    })
    expect(merged.status).toBe(200)
    expect((merged.body as { merged: boolean }).merged).toBe(true)
    const after = (await getPull(t.ctx, repo.id, pr.number))!
    expect(after.state).toBe('closed')
    expect(after.merged_at).toBeTruthy()
    expect(after.merge_commit_sha).toBeTruthy()
    // main now contains the feature files and a merge commit with two parents.
    await t.git(['fetch', '-q', 'origin'], work)
    const parents = (await t.git(['log', '-1', '--format=%P', 'origin/main'], work))
      .trim()
      .split(' ')
    expect(parents).toHaveLength(2)
    expect(await t.git(['show', 'origin/main:f1b.txt'], work)).toBe('two\n')
    // The merge produced a push run on main.
    const pushRuns = (await listRuns(t.ctx, repo.id, { event: 'push', branch: 'main' })).items
    expect(pushRuns.some((r) => r.sha === after.merge_commit_sha)).toBe(true)
    // Merging again fails.
    const again = await t.api(`/api/v1/repos/alice/prs/pulls/${pr.number}/merge`, {
      token: alice.token,
      body: {},
    })
    expect(again.status).toBe(405)
  })

  it('squash merges produce a single-parent commit', async () => {
    await t.git(['checkout', '-q', 'main'], work)
    await t.git(['pull', '-q', 'origin', 'main'], work)
    await t.git(['checkout', '-q', '-b', 'feat-2'], work)
    await commit('s1.txt', '1\n', 'squash one')
    await commit('s2.txt', '2\n', 'squash two')
    await t.git(['push', '-q', 'origin', 'feat-2'], work)
    const created = await t.api('/api/v1/repos/alice/prs/pulls', {
      token: alice.token,
      body: { title: 'Squash me', head: 'feat-2', base: 'main' },
    })
    const pr = created.body as { number: number }
    const merged = await t.api(`/api/v1/repos/alice/prs/pulls/${pr.number}/merge`, {
      token: alice.token,
      body: { merge_method: 'squash' },
    })
    expect(merged.status).toBe(200)
    await t.git(['fetch', '-q', 'origin'], work)
    const parents = (await t.git(['log', '-1', '--format=%P', 'origin/main'], work))
      .trim()
      .split(' ')
    expect(parents).toHaveLength(1)
    const subject = await t.git(['log', '-1', '--format=%s', 'origin/main'], work)
    expect(subject.trim()).toBe(`Squash me (#${pr.number})`)
    expect(await t.git(['show', 'origin/main:s2.txt'], work)).toBe('2\n')
  })

  it('reports conflicts instead of merging', async () => {
    await t.git(['checkout', '-q', 'main'], work)
    await t.git(['pull', '-q', 'origin', 'main'], work)
    await t.git(['checkout', '-q', '-b', 'conflict'], work)
    await commit('base.txt', 'conflict side\n', 'conflicting change')
    await t.git(['push', '-q', 'origin', 'conflict'], work)
    await t.git(['checkout', '-q', 'main'], work)
    await commit('base.txt', 'main side\n', 'main change')
    await t.git(['push', '-q', 'origin', 'main'], work)
    const created = await t.api('/api/v1/repos/alice/prs/pulls', {
      token: alice.token,
      body: { title: 'Conflict', head: 'conflict', base: 'main' },
    })
    const pr = created.body as { number: number }
    const merged = await t.api(`/api/v1/repos/alice/prs/pulls/${pr.number}/merge`, {
      token: alice.token,
      body: {},
    })
    expect(merged.status).toBe(405)
    expect((merged.body as { message: string }).message).toMatch(/conflicts/)
    const still = (await getPull(t.ctx, repo.id, pr.number))!
    expect(still.state).toBe('open')
    // Close and reopen via the issues API.
    const closed = await t.api(`/api/v1/repos/alice/prs/issues/${pr.number}`, {
      token: alice.token,
      method: 'PATCH',
      body: { state: 'closed' },
    })
    expect((closed.body as { state: string }).state).toBe('closed')
    const reopened = await t.api(`/api/v1/repos/alice/prs/issues/${pr.number}`, {
      token: alice.token,
      method: 'PATCH',
      body: { state: 'open' },
    })
    expect((reopened.body as { state: string }).state).toBe('open')
  })

  it('closes PRs whose head branch is deleted, and enforces permissions', async () => {
    const pr = (await t.api('/api/v1/repos/alice/prs/pulls?state=open', { token: alice.token }))
      .body as { number: number; head: { ref: string } }[]
    expect(pr.length).toBe(1)
    // bob cannot see the private repo at all
    const denied = await t.api(`/api/v1/repos/alice/prs/pulls/${pr[0]!.number}/merge`, {
      token: bob.token,
      body: {},
    })
    expect([401, 403, 404]).toContain(denied.status)
    await t.git(['push', '-q', 'origin', '--delete', 'conflict'], work)
    const after = (await getPull(t.ctx, repo.id, pr[0]!.number))!
    expect(after.state).toBe('closed')
    expect(after.merged_at).toBeNull()
  })

  it('creates issues with comments and lists them', async () => {
    const issue = await t.api('/api/v1/repos/alice/prs/issues', {
      token: alice.token,
      body: { title: 'Bug', body: 'It broke' },
    })
    expect(issue.status).toBe(201)
    const n = (issue.body as { number: number }).number
    const c = await t.api(`/api/v1/repos/alice/prs/issues/${n}/comments`, {
      token: alice.token,
      body: { body: 'me too' },
    })
    expect(c.status).toBe(201)
    const list = await t.api('/api/v1/repos/alice/prs/issues', { token: alice.token })
    expect(
      (list.body as { number: number; comments: number }[]).find((i) => i.number === n)!.comments,
    ).toBe(1)
    const closed = await t.api(`/api/v1/repos/alice/prs/issues/${n}`, {
      token: alice.token,
      method: 'PATCH',
      body: { state: 'closed' },
    })
    expect((closed.body as { state: string }).state).toBe('closed')
    // Issue and PR numbers share one sequence.
    expect(n).toBeGreaterThan(3)
  })
})
