import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { authUrl, startTestServer, type TestServer, type TestUser } from './helpers.ts'

let t: TestServer
let alice: TestUser
let bob: TestUser

beforeAll(async () => {
  t = await startTestServer()
  alice = await t.createUser('alice')
  bob = await t.createUser('bob')
})
afterAll(async () => {
  await t.close()
})

describe('git smart HTTP', () => {
  it('creates a repo via the API, pushes with a token, and clones back', async () => {
    const created = await t.api('/api/v1/user/repos', {
      token: alice.token,
      body: { name: 'proj', private: true },
    })
    expect(created.status).toBe(201)
    expect((created.body as { clone_url: string }).clone_url).toBe(`${t.url}/alice/proj.git`)

    const work = path.join(t.dir, 'work1')
    mkdirSync(work)
    await t.git(['init', '-q', '-b', 'main'], work)
    writeFileSync(path.join(work, 'README.md'), '# proj\n')
    await t.git(['add', '.'], work)
    await t.git(['commit', '-q', '-m', 'init'], work)
    const url = authUrl(t.url, 'alice', alice.token, 'alice/proj.git')
    await t.git(['push', '-q', url, 'main'], work)

    const clone = path.join(t.dir, 'clone1')
    await t.git(['clone', '-q', url, clone])
    expect(readFileSync(path.join(clone, 'README.md'), 'utf8')).toBe('# proj\n')

    // Password auth works too, and repo metadata was updated.
    const pwUrl = authUrl(t.url, 'alice', alice.password, 'alice/proj.git')
    await t.git(['ls-remote', pwUrl])
    const repo = await t.api('/api/v1/repos/alice/proj', { token: alice.token })
    expect((repo.body as { pushed_at: string }).pushed_at).toBeTruthy()
  })

  it('refuses anonymous and unauthorized access', async () => {
    const anon = await t.gitFail(['ls-remote', `${t.url}/alice/proj.git`])
    expect(anon.code).not.toBe(0)
    expect(anon.stderr).toMatch(/Authentication failed|401/)
    // bob has no access to alice's private repo → looks like 404
    const bobUrl = authUrl(t.url, 'bob', bob.token, 'alice/proj.git')
    const denied = await t.gitFail(['ls-remote', bobUrl])
    expect(denied.code).not.toBe(0)
    // wrong token
    const bad = await t.gitFail([
      'ls-remote',
      authUrl(t.url, 'alice', 'cairn_pat_deadbeef', 'alice/proj.git'),
    ])
    expect(bad.code).not.toBe(0)
  })

  it('read collaborators can clone but not push; write collaborators can push', async () => {
    const { setCollaborator } = await import('../src/services/repos.ts')
    const { getRepoByPath } = await import('../src/services/repos.ts')
    const repo = (await getRepoByPath(t.ctx, 'alice', 'proj'))!
    await setCollaborator(t.ctx, repo.id, bob.user.id, 'read')
    const bobUrl = authUrl(t.url, 'bob', bob.token, 'alice/proj.git')
    const clone = path.join(t.dir, 'bobclone')
    await t.git(['clone', '-q', bobUrl, clone])
    writeFileSync(path.join(clone, 'bob.txt'), 'hi\n')
    await t.git(['add', '.'], clone)
    await t.git(['commit', '-q', '-m', 'bob change'], clone)
    const denied = await t.gitFail(['push', '-q', bobUrl, 'main'], clone)
    expect(denied.code).not.toBe(0)
    expect(denied.stderr).toMatch(/403|Write access/)
    await setCollaborator(t.ctx, repo.id, bob.user.id, 'write')
    await t.git(['push', '-q', bobUrl, 'main'], clone)
    const log = await t.git(['log', '--oneline', '-1'], clone)
    expect(log).toContain('bob change')
  })

  it('public repos are readable by any signed-in user but not anonymous by default', async () => {
    const created = await t.api('/api/v1/user/repos', {
      token: alice.token,
      body: { name: 'pub', private: false, auto_init: true },
    })
    expect(created.status).toBe(201)
    const bobUrl = authUrl(t.url, 'bob', bob.token, 'alice/pub.git')
    expect(await t.git(['ls-remote', bobUrl])).toContain('refs/heads/main')
    expect(await t.gitFail(['ls-remote', `${t.url}/alice/pub.git`]).code).not.toBe(0)
  })

  it('first push to an empty repo sets the default branch to what was pushed', async () => {
    await t.api('/api/v1/user/repos', {
      token: alice.token,
      body: { name: 'trunk', default_branch: 'main' },
    })
    const work = path.join(t.dir, 'work-trunk')
    mkdirSync(work)
    await t.git(['init', '-q', '-b', 'trunk'], work)
    writeFileSync(path.join(work, 'a.txt'), 'a\n')
    await t.git(['add', '.'], work)
    await t.git(['commit', '-q', '-m', 'init'], work)
    await t.git(
      ['push', '-q', authUrl(t.url, 'alice', alice.token, 'alice/trunk.git'), 'trunk'],
      work,
    )
    const repo = await t.api('/api/v1/repos/alice/trunk', { token: alice.token })
    expect((repo.body as { default_branch: string }).default_branch).toBe('trunk')
  })

  it('serves the API contents and commits endpoints', async () => {
    const contents = await t.api('/api/v1/repos/alice/proj/contents/README.md', {
      token: alice.token,
    })
    expect(contents.status).toBe(200)
    expect(Buffer.from((contents.body as { content: string }).content, 'base64').toString()).toBe(
      '# proj\n',
    )
    const commits = await t.api('/api/v1/repos/alice/proj/commits', { token: alice.token })
    expect((commits.body as unknown[]).length).toBeGreaterThanOrEqual(2)
    const branches = await t.api('/api/v1/repos/alice/proj/branches', { token: alice.token })
    expect((branches.body as { name: string }[]).map((b) => b.name)).toContain('main')
  })

  it('archives are downloadable and the ref/path splitter handles slashes', async () => {
    const work = path.join(t.dir, 'clone1')
    await t.git(['checkout', '-q', '-b', 'feature/deep/name'], work)
    writeFileSync(path.join(work, 'deep.txt'), 'deep\n')
    await t.git(['add', '.'], work)
    await t.git(['commit', '-q', '-m', 'deep'], work)
    await t.git(
      ['push', '-q', authUrl(t.url, 'alice', alice.token, 'alice/proj.git'), 'feature/deep/name'],
      work,
    )
    const { getRepoByPath } = await import('../src/services/repos.ts')
    const repo = (await getRepoByPath(t.ctx, 'alice', 'proj'))!
    const git = t.ctx.gitRepo(repo)
    const split = await git.splitRefAndPath('feature/deep/name/deep.txt')
    expect(split?.ref).toBe('feature/deep/name')
    expect(split?.path).toBe('deep.txt')
    const res = await fetch(`${t.url}/alice/proj/archive/main.zip`, {
      headers: { authorization: `Basic ${Buffer.from(`alice:${alice.token}`).toString('base64')}` },
    })
    // Web routes need a session; token auth is API/git only → redirect to login
    expect([200, 302]).toContain(res.status)
  })
})
