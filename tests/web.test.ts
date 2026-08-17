import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findUserByUsername } from '../src/services/users.ts'
import { csrfFromCookie, loginSession, startTestServer, type TestServer } from './helpers.ts'

let t: TestServer

beforeAll(async () => {
  t = await startTestServer()
})
afterAll(async () => {
  await t.close()
})

async function post(path: string, cookie: string, form: Record<string, string>) {
  return t.api(path, { cookie, form: { _csrf: csrfFromCookie(cookie), ...form } })
}

describe('web UI', () => {
  let adminCookie: string
  let bobCookie: string

  it('registers the first user as an administrator via the form', async () => {
    const first = await fetch(`${t.url}/register`, { redirect: 'manual' })
    expect(first.status).toBe(200)
    const csrf = first.headers
      .getSetCookie()
      .find((c) => c.startsWith('cairn_csrf='))!
      .split(';')[0]!
      .split('=')[1]!
    const res = await t.api('/register', {
      cookie: `cairn_csrf=${csrf}`,
      form: {
        _csrf: csrf,
        username: 'carol',
        email: 'carol@example.com',
        password: 'carolpass1',
        display_name: 'Carol',
      },
    })
    expect(res.status).toBe(302)
    const carol = await findUserByUsername(t.ctx, 'carol')
    expect(carol?.is_admin).toBe(true)
    // Second user is not an admin.
    const res2 = await t.api('/register', {
      cookie: `cairn_csrf=${csrf}`,
      form: { _csrf: csrf, username: 'bob', email: 'bob@example.com', password: 'bobpass123' },
    })
    expect(res2.status).toBe(302)
    expect((await findUserByUsername(t.ctx, 'bob'))?.is_admin).toBe(false)
    adminCookie = await loginSession(t, 'carol', 'carolpass1')
    bobCookie = await loginSession(t, 'bob', 'bobpass123')
  })

  it('rejects wrong passwords and missing CSRF tokens', async () => {
    await expect(loginSession(t, 'carol', 'nope')).rejects.toThrow(/401/)
    const res = await t.api('/new', { cookie: adminCookie, form: { name: 'x' } })
    expect(res.status).toBe(403)
  })

  it('creates a repository through the form and renders its pages', async () => {
    const res = await post('/new', adminCookie, {
      owner: 'carol',
      name: 'site',
      description: 'd',
      visibility: 'private',
      init_readme: '1',
      default_branch: 'main',
    })
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/carol/site')
    for (const p of [
      '/carol/site',
      '/carol/site/commits',
      '/carol/site/branches',
      '/carol/site/blob/main/README.md',
      '/carol/site/issues',
      '/carol/site/pulls',
      '/carol/site/actions',
      '/carol/site/settings',
      '/carol/site/settings/runners',
      '/carol/site/labels',
      '/carol',
      '/',
    ]) {
      const page = await fetch(`${t.url}${p}`, { headers: { cookie: adminCookie } })
      expect(page.status, p).toBe(200)
      const html = await page.text()
      expect(html, p).not.toContain('[object Promise]')
      expect(html, p).not.toContain('[object Object]')
    }
    // README rendered as markdown
    const home = await (
      await fetch(`${t.url}/carol/site`, { headers: { cookie: adminCookie } })
    ).text()
    expect(home).toContain('<h1 id="site">site</h1>')
  })

  it('hides private repos from other users and guards settings', async () => {
    const asBob = await fetch(`${t.url}/carol/site`, {
      headers: { cookie: bobCookie },
      redirect: 'manual',
    })
    expect(asBob.status).toBe(404)
    const anon = await fetch(`${t.url}/carol/site`, { redirect: 'manual' })
    expect(anon.status).toBe(302)
    expect(anon.headers.get('location')).toContain('/login?next=')
    // Add bob as read collaborator → can view, cannot access settings
    const add = await post('/carol/site/settings/collaborators', adminCookie, {
      username: 'bob',
      permission: 'read',
    })
    expect(add.status).toBe(302)
    expect((await fetch(`${t.url}/carol/site`, { headers: { cookie: bobCookie } })).status).toBe(
      200,
    )
    expect(
      (
        await fetch(`${t.url}/carol/site/settings`, {
          headers: { cookie: bobCookie },
          redirect: 'manual',
        })
      ).status,
    ).toBe(403)
    // Bob cannot create branches (write action)
    const br = await post('/carol/site/branches', bobCookie, { name: 'nope', from: 'main' })
    expect(br.status).toBe(403)
  })

  it('supports issues, labels and comments through forms', async () => {
    const created = await post('/carol/site/issues', bobCookie, {
      title: 'Broken',
      body: 'Steps **bold**',
    })
    expect(created.status).toBe(302)
    const loc = created.headers.get('location')!
    expect(loc).toMatch(/\/carol\/site\/issues\/\d+$/)
    const page = await (await fetch(`${t.url}${loc}`, { headers: { cookie: bobCookie } })).text()
    expect(page).toContain('<strong>bold</strong>')
    const comment = await post(`${loc}/comments`, bobCookie, { body: 'a comment' })
    expect(comment.status).toBe(302)
    const label = await post('/carol/site/labels', adminCookie, {
      name: 'urgent',
      color: '#ff0000',
      description: 'now',
    })
    expect(label.status).toBe(302)
    const withComment = await (
      await fetch(`${t.url}${loc}`, { headers: { cookie: adminCookie } })
    ).text()
    expect(withComment).toContain('a comment')
    expect(withComment).toContain('urgent')
    // Author (bob, read-only) can close their own issue
    const close = await post(`${loc}/state`, bobCookie, { action: 'close', body: '' })
    expect(close.status).toBe(302)
    const closed = await (await fetch(`${t.url}${loc}`, { headers: { cookie: bobCookie } })).text()
    expect(closed).toContain('Closed')
  })

  it('manages tokens, secrets and runners from settings pages', async () => {
    const tok = await post('/settings/tokens', adminCookie, { name: 'cli', expires: '30' })
    expect(tok.status).toBe(200)
    const html = String(tok.body)
    const m = html.match(/cairn_pat_[a-f0-9]{40}/)
    expect(m).toBeTruthy()
    // The new token authenticates API calls
    const me = await t.api('/api/v1/user', { token: m![0] })
    expect((me.body as { login: string }).login).toBe('carol')
    // Secrets
    const sec = await post('/carol/site/settings/secrets', adminCookie, {
      name: 'DEPLOY_KEY',
      value: 'shh',
    })
    expect(sec.status).toBe(302)
    const secretsPage = await (
      await fetch(`${t.url}/carol/site/settings/secrets`, { headers: { cookie: adminCookie } })
    ).text()
    expect(secretsPage).toContain('DEPLOY_KEY')
    expect(secretsPage).not.toContain('shh')
    // Runner registration token
    const reg = await post('/carol/site/settings/runners/token', adminCookie, {})
    expect(reg.status).toBe(200)
    expect(String(reg.body)).toMatch(/cairn_reg_[a-f0-9]{40}/)
    // Admin pages
    for (const p of [
      '/admin',
      '/admin/users',
      '/admin/runners',
      '/settings',
      '/settings/security',
      '/settings/runners',
      '/settings/secrets',
      '/explore',
      '/orgs/new',
    ]) {
      expect((await fetch(`${t.url}${p}`, { headers: { cookie: adminCookie } })).status, p).toBe(
        200,
      )
    }
    expect(
      (await fetch(`${t.url}/admin`, { headers: { cookie: bobCookie }, redirect: 'manual' }))
        .status,
    ).toBe(403)
  })

  it('creates organizations with members and org-owned repos', async () => {
    const org = await post('/orgs/new', adminCookie, {
      name: 'acme',
      display_name: 'ACME',
      description: 'org',
    })
    expect(org.status).toBe(302)
    const member = await post('/orgs/acme/settings/members', adminCookie, {
      username: 'bob',
      role: 'member',
    })
    expect(member.status).toBe(302)
    const repo = await post('/new', bobCookie, {
      owner: 'acme',
      name: 'tools',
      visibility: 'private',
      init_readme: '1',
      default_branch: 'main',
    })
    expect(repo.status).toBe(302)
    // bob (member) has write access: can create a branch; not admin: no settings
    expect(
      (await post('/acme/tools/branches', bobCookie, { name: 'b1', from: 'main' })).status,
    ).toBe(302)
    expect(
      (
        await fetch(`${t.url}/acme/tools/settings`, {
          headers: { cookie: bobCookie },
          redirect: 'manual',
        })
      ).status,
    ).toBe(403)
    // owner (carol) sees settings; org page lists repo
    expect(
      (await fetch(`${t.url}/acme/tools/settings`, { headers: { cookie: adminCookie } })).status,
    ).toBe(200)
    expect(
      await (await fetch(`${t.url}/acme`, { headers: { cookie: bobCookie } })).text(),
    ).toContain('tools')
    // org settings pages
    for (const p of [
      '/orgs/acme/settings',
      '/orgs/acme/settings/members',
      '/orgs/acme/settings/runners',
      '/orgs/acme/settings/secrets',
    ]) {
      expect((await fetch(`${t.url}${p}`, { headers: { cookie: adminCookie } })).status, p).toBe(
        200,
      )
      expect(
        (await fetch(`${t.url}${p}`, { headers: { cookie: bobCookie }, redirect: 'manual' }))
          .status,
        p,
      ).toBe(403)
    }
  })

  it('serves health, readiness, metrics and 404 pages', async () => {
    expect((await fetch(`${t.url}/healthz`)).status).toBe(200)
    expect((await fetch(`${t.url}/readyz`)).status).toBe(200)
    const metrics = await (await fetch(`${t.url}/metrics`)).text()
    expect(metrics).toContain('cairn_ci_total')
    const missing = await fetch(`${t.url}/nobody/nothing`, { headers: { cookie: adminCookie } })
    expect(missing.status).toBe(404)
    const missingApi = await t.api('/api/v1/repos/nobody/nothing', { token: 'cairn_pat_bad' })
    expect(missingApi.status).toBe(401)
    // Session cookies may read but not write via the API.
    const viaSession = await t.api('/api/v1/user/repos', {
      cookie: adminCookie,
      body: { name: 'x' },
    })
    expect(viaSession.status).toBe(401)
    expect((await t.api('/api/v1/user', { cookie: adminCookie })).status).toBe(200)
  })
})
