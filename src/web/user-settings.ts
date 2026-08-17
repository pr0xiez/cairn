import { Hono } from 'hono'
import { html } from 'hono/html'
import { requireUser, setFlash } from '../auth/middleware.ts'
import type { Ctx, Env } from '../http.ts'
import { verifyPassword } from '../lib/crypto.ts'
import { HttpError, notFound } from '../lib/errors.ts'
import {
  createRegistrationToken,
  deleteRunner,
  getRunner,
  listRunners,
} from '../services/runners.ts'
import { deleteSecret, listSecrets, setSecret } from '../services/secrets.ts'
import { deleteUserSessions } from '../services/sessions.ts'
import { createAccessToken, deleteAccessToken, listAccessTokens } from '../services/tokens.ts'
import { setPassword, updateUser } from '../services/users.ts'
import { csrfField, time } from './components.ts'
import { page } from './layout.ts'
import { runnersPanel, secretsPanel } from './settings.ts'

export const userSettingsRoutes = new Hono<Env>()
userSettingsRoutes.use('*', requireUser)

function nav(current: string) {
  const item = (key: string, label: string) =>
    html`<a class="${current === key ? 'active' : ''}" href="/settings${key ? `/${key}` : ''}">${label}</a>`
  return html`<nav class="side-nav">${item('', 'Profile')}${item('security', 'Password')}${item('tokens', 'Access tokens')}${item('secrets', 'Secrets')}${item('runners', 'Runners')}</nav>`
}

function settingsPage(c: Ctx, key: string, title: string, content: ReturnType<typeof html>) {
  return page(c, {
    title,
    content: html`<div class="two-col left-nav">${nav(key)}<div>${content}</div></div>`,
  })
}

userSettingsRoutes.get('/', (c) => {
  const user = c.get('user')!
  return settingsPage(
    c,
    '',
    'Profile settings',
    html`<div class="box"><div class="box-header"><h3>Public profile</h3></div><div class="box-body"><form method="post" action="/settings">${csrfField(c.get('csrf'))}
      <div class="field"><label>Username</label><input type="text" value="${user.username}" disabled></div>
      <div class="field"><label>Display name</label><input type="text" name="display_name" value="${user.display_name ?? ''}"></div>
      <div class="field"><label>Email</label><input type="email" name="email" value="${user.email ?? ''}"><div class="hint">Used as the author email on merges made through the web UI.</div></div>
      <div class="field"><label>Bio</label><textarea name="bio" style="min-height:80px">${user.bio ?? ''}</textarea></div>
      <button class="btn primary">Update profile</button></form></div></div>
      ${user.external_provider ? html`<p class="muted small mt-1">Signed in via ${user.external_provider === 'azure' ? 'Microsoft Entra ID' : user.external_provider}.</p>` : ''}`,
  )
})

userSettingsRoutes.post('/', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const body = await c.req.parseBody()
  await updateUser(ctx, user.id, {
    displayName: String(body.display_name ?? ''),
    email: String(body.email ?? ''),
    bio: String(body.bio ?? ''),
  })
  setFlash(c, 'success', 'Profile updated.')
  return c.redirect('/settings')
})

userSettingsRoutes.get('/security', (c) => {
  const user = c.get('user')!
  return settingsPage(
    c,
    'security',
    'Password',
    html`<div class="box"><div class="box-header"><h3>Change password</h3></div><div class="box-body"><form method="post" action="/settings/security">${csrfField(c.get('csrf'))}
      ${user.password_hash ? html`<div class="field"><label>Current password</label><input type="password" name="current" required autocomplete="current-password"></div>` : html`<p class="muted">You signed up with single sign-on and have no password yet. Setting one lets you use HTTPS git with your password (a token is still recommended).</p>`}
      <div class="field"><label>New password</label><input type="password" name="password" required minlength="8" autocomplete="new-password"></div>
      <div class="field"><label>Confirm new password</label><input type="password" name="confirm" required minlength="8" autocomplete="new-password"></div>
      <button class="btn primary">Update password</button></form></div></div>`,
  )
})

userSettingsRoutes.post('/security', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const body = await c.req.parseBody()
  if (user.password_hash && !(await verifyPassword(String(body.current ?? ''), user.password_hash)))
    throw new HttpError(400, 'Current password is incorrect')
  if (String(body.password) !== String(body.confirm))
    throw new HttpError(400, 'Passwords do not match')
  await setPassword(ctx, user.id, String(body.password ?? ''))
  await deleteUserSessions(ctx, user.id)
  setFlash(c, 'success', 'Password updated. Please sign in again.')
  return c.redirect('/login')
})

userSettingsRoutes.get('/tokens', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const tokens = await listAccessTokens(ctx, user.id)
  return settingsPage(
    c,
    'tokens',
    'Personal access tokens',
    html`${c.get('flash')?.kind === 'success' && c.get('flash')?.message.startsWith('cairn_pat_') ? '' : ''}
      <div class="box"><div class="box-header"><h3>Personal access tokens</h3><span class="spacer"></span><span class="muted small">Use as the password for git over HTTPS and as a Bearer token for the API.</span></div>
      ${tokens.map((t) => html`<div class="box-row"><div class="grow"><strong>${t.name}</strong> <code class="muted">${t.token_prefix}…</code><div class="meta">Created ${time(t.created_at)}${t.last_used_at ? html` · last used ${time(t.last_used_at)}` : ' · never used'}${t.expires_at ? html` · expires ${time(t.expires_at)}` : ''}</div></div><form method="post" action="/settings/tokens/${t.id}/delete" data-confirm="Revoke token ${t.name}?">${csrfField(c.get('csrf'))}<button class="btn sm danger">Revoke</button></form></div>`)}
      <div class="box-row"><form method="post" action="/settings/tokens" class="row grow">${csrfField(c.get('csrf'))}<input type="text" name="name" placeholder="What's this token for?" required><select name="expires" style="width:auto"><option value="">No expiry</option><option value="30">30 days</option><option value="90">90 days</option><option value="365">1 year</option></select><button class="btn primary">Generate token</button></form></div></div>`,
  )
})

userSettingsRoutes.post('/tokens', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const body = await c.req.parseBody()
  const days = Number(body.expires ?? 0)
  const { token, row } = await createAccessToken(
    ctx,
    user.id,
    String(body.name ?? ''),
    days > 0 ? new Date(Date.now() + days * 86400_000) : null,
  )
  const tokens = await listAccessTokens(ctx, user.id)
  return settingsPage(
    c,
    'tokens',
    'Personal access tokens',
    html`<div class="token-reveal"><strong>Copy your new token now — it won't be shown again.</strong><div class="clone-box mt-1"><input type="text" readonly value="${token}" onclick="this.select()"><button class="btn" data-copy="${token}">Copy</button></div>
      <div class="muted small mt-1">Example: <code>git clone ${ctx.config.baseUrl}/${user.username}/repo.git</code> and use <code>${user.username}</code> / this token when prompted.</div></div>
      <div class="box"><div class="box-header"><h3>Personal access tokens</h3></div>
      ${tokens.map((t) => html`<div class="box-row"><div class="grow"><strong>${t.name}</strong> <code class="muted">${t.token_prefix}…</code>${t.id === row.id ? html` <span class="badge">new</span>` : ''}<div class="meta">Created ${time(t.created_at)}</div></div><form method="post" action="/settings/tokens/${t.id}/delete">${csrfField(c.get('csrf'))}<button class="btn sm danger">Revoke</button></form></div>`)}
      </div>`,
  )
})

userSettingsRoutes.post('/tokens/:id/delete', async (c) => {
  const ctx = c.get('ctx')
  await deleteAccessToken(ctx, c.get('user')!.id, Number(c.req.param('id')))
  setFlash(c, 'success', 'Token revoked.')
  return c.redirect('/settings/tokens')
})

userSettingsRoutes.get('/secrets', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const secrets = await listSecrets(ctx, { kind: 'owner', id: user.id })
  return settingsPage(
    c,
    'secrets',
    'Secrets',
    html`${secretsPanel(c, '/settings/secrets', secrets, 'User')}<p class="muted small mt-1">Available to workflow jobs in every repository you own.</p>`,
  )
})

userSettingsRoutes.post('/secrets', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const body = await c.req.parseBody()
  await setSecret(
    ctx,
    { kind: 'owner', id: user.id },
    String(body.name ?? ''),
    String(body.value ?? ''),
    user.id,
  )
  return c.redirect('/settings/secrets')
})

userSettingsRoutes.post('/secrets/delete', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const body = await c.req.parseBody()
  await deleteSecret(ctx, { kind: 'owner', id: user.id }, String(body.name ?? ''))
  return c.redirect('/settings/secrets')
})

userSettingsRoutes.get('/runners', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const runners = await listRunners(ctx, { kind: 'owner', id: user.id })
  return settingsPage(
    c,
    'runners',
    'Runners',
    runnersPanel(c, '/settings/runners', runners, 'Your', null),
  )
})

userSettingsRoutes.post('/runners/token', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const reg = await createRegistrationToken(ctx, { kind: 'owner', id: user.id }, user.id)
  const runners = await listRunners(ctx, { kind: 'owner', id: user.id })
  return settingsPage(
    c,
    'runners',
    'Runners',
    runnersPanel(c, '/settings/runners', runners, 'Your', reg),
  )
})

userSettingsRoutes.post('/runners/:id/delete', async (c) => {
  const ctx = c.get('ctx')
  const user = c.get('user')!
  const runner = await getRunner(ctx, Number(c.req.param('id')))
  if (runner?.scope_kind !== 'owner' || runner.scope_id !== user.id) throw notFound()
  await deleteRunner(ctx, runner.id)
  return c.redirect('/settings/runners')
})
