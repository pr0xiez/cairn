import type { MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { html } from 'hono/html'
import { requireUser, setFlash } from '../auth/middleware.ts'
import type { Ctx, Env } from '../http.ts'
import { forbidden, HttpError, notFound } from '../lib/errors.ts'
import {
  addOrgMember,
  createOrg,
  getOrg,
  listOrgMembers,
  orgRole,
  removeOrgMember,
  updateOrg,
} from '../services/orgs.ts'
import {
  createRegistrationToken,
  deleteRunner,
  getRunner,
  listRunners,
} from '../services/runners.ts'
import { deleteSecret, listSecrets, setSecret } from '../services/secrets.ts'
import type { UserRow } from '../services/types.ts'
import { deleteUser } from '../services/users.ts'
import { avatar, csrfField } from './components.ts'
import { page } from './layout.ts'
import { runnersPanel, secretsPanel } from './settings.ts'

export const orgRoutes = new Hono<Env>()

orgRoutes.get('/new', requireUser, (c) => {
  const ctx = c.get('ctx')
  if (!ctx.config.allowOrgCreation && !c.get('user')!.is_admin)
    throw forbidden('Only administrators can create organizations')
  return page(c, {
    title: 'New organization',
    containerClass: 'narrow',
    content: html`<h2>Create an organization</h2><p class="muted">Organizations own repositories and runners that a whole team shares. Members get write access to every repository; owners get admin access.</p>
      <form method="post" action="/orgs/new">${csrfField(c.get('csrf'))}
        <div class="field"><label>Organization name</label><input type="text" name="name" required pattern="[a-z0-9][a-z0-9-]*" autofocus><div class="hint">Lowercase letters, digits and hyphens. Becomes the URL: /your-org</div></div>
        <div class="field"><label>Display name</label><input type="text" name="display_name"></div>
        <div class="field"><label>Description</label><input type="text" name="description"></div>
        <button class="btn primary">Create organization</button></form>`,
  })
})

orgRoutes.post('/new', requireUser, async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  if (!ctx.config.allowOrgCreation && !user.is_admin)
    throw forbidden('Only administrators can create organizations')
  const body = await c.req.parseBody()
  const org = await createOrg(ctx, {
    name: String(body.name ?? ''),
    displayName: String(body.display_name ?? ''),
    description: String(body.description ?? ''),
    creatorId: user.id,
  })
  setFlash(c, 'success', `Organization ${org.username} created.`)
  return c.redirect(`/${org.username}`)
})

const loadOrg: MiddlewareHandler<Env> = async (c, next) => {
  const ctx = c.get('ctx')
  const org = await getOrg(ctx, c.req.param('org') ?? '')
  if (!org) throw notFound('Organization not found')
  const user = c.get('user')
  const role = await orgRole(ctx, org.id, user?.id)
  if (!user?.is_admin && role !== 'owner')
    throw forbidden('Only organization owners can manage settings')
  c.set('org', org)
  await next()
}

orgRoutes.use('/:org/settings/*', requireUser, loadOrg)
orgRoutes.use('/:org/settings', requireUser, loadOrg)

function nav(org: UserRow, current: string) {
  const b = `/orgs/${org.username}/settings`
  const item = (key: string, label: string) =>
    html`<a class="${current === key ? 'active' : ''}" href="${b}${key ? `/${key}` : ''}">${label}</a>`
  return html`<nav class="side-nav">${item('', 'General')}${item('members', 'Members')}${item('secrets', 'Secrets')}${item('runners', 'Runners')}</nav>`
}

function orgPage(c: Ctx, key: string, title: string, content: ReturnType<typeof html>) {
  const org = c.get('org')
  return page(c, {
    title: `${title} · ${org.username}`,
    content: html`<div class="profile-head">${avatar(org.username, 'lg')}<div><h1><a href="/${org.username}">${org.display_name ?? org.username}</a></h1><div class="muted">Organization settings</div></div></div><div class="two-col left-nav">${nav(org, key)}<div>${content}</div></div>`,
  })
}

orgRoutes.get('/:org/settings', (c) => {
  const org = c.get('org')
  return orgPage(
    c,
    '',
    'Settings',
    html`<div class="box"><div class="box-header"><h3>General</h3></div><div class="box-body"><form method="post" action="/orgs/${org.username}/settings">${csrfField(c.get('csrf'))}
      <div class="field"><label>Display name</label><input type="text" name="display_name" value="${org.display_name ?? ''}"></div>
      <div class="field"><label>Description</label><input type="text" name="description" value="${org.bio ?? ''}"></div>
      <button class="btn primary">Save</button></form></div></div>
      <div class="box mt-2" style="border-color:var(--danger)"><div class="box-header"><h3 class="text-danger">Danger zone</h3></div><div class="box-row"><div class="grow"><strong>Delete this organization</strong><div class="meta">Deletes every repository it owns.</div></div><form method="post" action="/orgs/${org.username}/settings/delete" data-confirm="Delete organization ${org.username} and ALL of its repositories?">${csrfField(c.get('csrf'))}<input type="text" name="confirm" placeholder="Type ${org.username}" required style="width:200px;display:inline-block;margin-right:8px"><button class="btn danger">Delete</button></form></div></div>`,
  )
})

orgRoutes.post('/:org/settings', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const body = await c.req.parseBody()
  await updateOrg(ctx, org.id, {
    displayName: String(body.display_name ?? ''),
    description: String(body.description ?? ''),
  })
  setFlash(c, 'success', 'Organization updated.')
  return c.redirect(`/orgs/${org.username}/settings`)
})

orgRoutes.post('/:org/settings/delete', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const body = await c.req.parseBody()
  if (String(body.confirm ?? '') !== org.username)
    throw new HttpError(400, 'Confirmation did not match')
  const { listReposForOwner, deleteRepo } = await import('../services/repos.ts')
  for (const r of await listReposForOwner(ctx, org.id, c.get('user'))) await deleteRepo(ctx, r)
  await deleteUser(ctx, org.id)
  setFlash(c, 'success', `Organization ${org.username} deleted.`)
  return c.redirect('/')
})

orgRoutes.get('/:org/settings/members', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const members = await listOrgMembers(ctx, org.id)
  const b = `/orgs/${org.username}/settings/members`
  return orgPage(
    c,
    'members',
    'Members',
    html`<div class="box"><div class="box-header"><h3>Members</h3></div>
      ${members.map((m) => html`<div class="box-row">${avatar(m.username)}<a class="grow" href="/${m.username}"><strong>${m.username}</strong></a><form method="post" action="${b}" class="row">${csrfField(c.get('csrf'))}<input type="hidden" name="username" value="${m.username}"><select name="role" onchange="this.form.submit()"><option value="member" ${m.role === 'member' ? 'selected' : ''}>member</option><option value="owner" ${m.role === 'owner' ? 'selected' : ''}>owner</option></select></form><form method="post" action="${b}/remove">${csrfField(c.get('csrf'))}<input type="hidden" name="user_id" value="${m.id}"><button class="btn sm danger">Remove</button></form></div>`)}
      <div class="box-row"><form method="post" action="${b}" class="row grow">${csrfField(c.get('csrf'))}<input type="text" name="username" placeholder="Username" required><select name="role" style="width:auto"><option value="member">member</option><option value="owner">owner</option></select><button class="btn primary">Add member</button></form></div></div>`,
  )
})

orgRoutes.post('/:org/settings/members', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const body = await c.req.parseBody()
  await addOrgMember(
    ctx,
    org.id,
    String(body.username ?? ''),
    body.role === 'owner' ? 'owner' : 'member',
  )
  return c.redirect(`/orgs/${org.username}/settings/members`)
})

orgRoutes.post('/:org/settings/members/remove', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const body = await c.req.parseBody()
  await removeOrgMember(ctx, org.id, Number(body.user_id))
  return c.redirect(`/orgs/${org.username}/settings/members`)
})

orgRoutes.get('/:org/settings/secrets', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const secrets = await listSecrets(ctx, { kind: 'owner', id: org.id })
  return orgPage(
    c,
    'secrets',
    'Secrets',
    secretsPanel(c, `/orgs/${org.username}/settings/secrets`, secrets, 'Organization'),
  )
})

orgRoutes.post('/:org/settings/secrets', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const body = await c.req.parseBody()
  await setSecret(
    ctx,
    { kind: 'owner', id: org.id },
    String(body.name ?? ''),
    String(body.value ?? ''),
    c.get('user')!.id,
  )
  return c.redirect(`/orgs/${org.username}/settings/secrets`)
})

orgRoutes.post('/:org/settings/secrets/delete', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const body = await c.req.parseBody()
  await deleteSecret(ctx, { kind: 'owner', id: org.id }, String(body.name ?? ''))
  return c.redirect(`/orgs/${org.username}/settings/secrets`)
})

orgRoutes.get('/:org/settings/runners', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const runners = await listRunners(ctx, { kind: 'owner', id: org.id })
  return orgPage(
    c,
    'runners',
    'Runners',
    runnersPanel(c, `/orgs/${org.username}/settings/runners`, runners, 'Organization', null),
  )
})

orgRoutes.post('/:org/settings/runners/token', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const reg = await createRegistrationToken(ctx, { kind: 'owner', id: org.id }, c.get('user')!.id)
  const runners = await listRunners(ctx, { kind: 'owner', id: org.id })
  return orgPage(
    c,
    'runners',
    'Runners',
    runnersPanel(c, `/orgs/${org.username}/settings/runners`, runners, 'Organization', reg),
  )
})

orgRoutes.post('/:org/settings/runners/:id/delete', async (c) => {
  const ctx = c.get('ctx')
  const org = c.get('org')
  const runner = await getRunner(ctx, Number(c.req.param('id')))
  if (runner?.scope_kind !== 'owner' || runner.scope_id !== org.id) throw notFound()
  await deleteRunner(ctx, runner.id)
  return c.redirect(`/orgs/${org.username}/settings/runners`)
})
