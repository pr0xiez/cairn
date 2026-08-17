import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { html } from 'hono/html'
import { isSecure, SESSION_COOKIE, setFlash } from '../auth/middleware.ts'
import { buildAuthorizeUrl, exchangeCode, resolveAzureUser } from '../auth/oidc.ts'
import type { Ctx, Env } from '../http.ts'
import { HttpError } from '../lib/errors.ts'
import { RateLimiter } from '../lib/ratelimit.ts'
import { createSession, deleteSession, SESSION_TTL_MS } from '../services/sessions.ts'
import { authenticatePassword, countUsers, createUser } from '../services/users.ts'
import { csrfField } from './components.ts'
import { page } from './layout.ts'

export const authRoutes = new Hono<Env>()

// 10 failed sign-ins per identity per 15 minutes, per process.
const loginLimiter = new RateLimiter(10, 15 * 60_000)

function clientKey(c: Ctx, username: string): string {
  const ip =
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    c.env.incoming.socket?.remoteAddress ||
    'unknown'
  return `${ip}|${username.toLowerCase()}`
}

function safeNext(next: string | undefined): string {
  if (!next?.startsWith('/') || next.startsWith('//')) return '/'
  return next
}

async function startSession(c: Ctx, userId: number, next: string): Promise<Response> {
  const ctx = c.get('ctx')
  const sid = await createSession(ctx, userId, {
    ip: c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    userAgent: c.req.header('user-agent') ?? null,
  })
  setCookie(c, SESSION_COOKIE, sid, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecure(c),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  })
  return c.redirect(safeNext(next))
}

function loginForm(c: Ctx, opts: { error?: string; next?: string; username?: string }) {
  const ctx = c.get('ctx')
  return page(c, {
    title: 'Sign in',
    content: html`<div class="auth-box">
      <h1>Sign in to Cairn</h1>
      ${opts.error ? html`<div class="flash error">${opts.error}</div>` : ''}
      <div class="box"><div class="box-body">
        ${
          ctx.config.azureAuth
            ? html`<a class="btn" style="width:100%;justify-content:center" href="/login/azure?next=${encodeURIComponent(opts.next ?? '/')}">
                <svg width="16" height="16" viewBox="0 0 21 21"><rect x="1" y="1" width="9" height="9" fill="#f25022"/><rect x="11" y="1" width="9" height="9" fill="#7fba00"/><rect x="1" y="11" width="9" height="9" fill="#00a4ef"/><rect x="11" y="11" width="9" height="9" fill="#ffb900"/></svg>
                Sign in with Microsoft</a>
              <div class="divider">or</div>`
            : ''
        }
        <form method="post" action="/login">
          ${csrfField(c.get('csrf'))}
          <input type="hidden" name="next" value="${opts.next ?? '/'}">
          <div class="field"><label>Username or email</label><input type="text" name="username" value="${opts.username ?? ''}" autofocus autocomplete="username" required></div>
          <div class="field"><label>Password</label><input type="password" name="password" autocomplete="current-password" required></div>
          <button class="btn primary" style="width:100%;justify-content:center">Sign in</button>
        </form>
      </div></div>
      ${ctx.config.allowRegistration ? html`<p class="mt-2" style="text-align:center">New here? <a href="/register">Create an account</a>.</p>` : ''}
    </div>`,
  })
}

authRoutes.get('/login', (c) => {
  if (c.get('user')) return c.redirect(safeNext(c.req.query('next')))
  return loginForm(c, { next: c.req.query('next') })
})

authRoutes.post('/login', async (c) => {
  const ctx = c.get('ctx')
  const body = await c.req.parseBody()
  const username = String(body.username ?? '').trim()
  const password = String(body.password ?? '')
  const next = String(body.next ?? '/')
  const key = clientKey(c, username)
  if (loginLimiter.hit(key)) {
    const res = await loginForm(c, {
      error: 'Too many sign-in attempts. Try again in a few minutes.',
      next,
      username,
    })
    return new Response(res.body, { status: 429, headers: res.headers })
  }
  const user = await authenticatePassword(ctx, username, password)
  if (!user) {
    const res = await loginForm(c, { error: 'Incorrect username or password.', next, username })
    return new Response(res.body, { status: 401, headers: res.headers })
  }
  loginLimiter.reset(key)
  return startSession(c, user.id, next)
})

authRoutes.post('/logout', async (c) => {
  const ctx = c.get('ctx')
  const sid = c.get('sessionId')
  if (sid) await deleteSession(ctx, sid)
  deleteCookie(c, SESSION_COOKIE, { path: '/' })
  return c.redirect('/')
})

function registerForm(c: Ctx, opts: { error?: string; values?: Record<string, string> } = {}) {
  const v = opts.values ?? {}
  return page(c, {
    title: 'Create account',
    content: html`<div class="auth-box">
      <h1>Create your account</h1>
      ${opts.error ? html`<div class="flash error">${opts.error}</div>` : ''}
      <div class="box"><div class="box-body">
        <form method="post" action="/register">
          ${csrfField(c.get('csrf'))}
          <div class="field"><label>Username</label><input type="text" name="username" value="${v.username ?? ''}" required pattern="[a-z0-9][a-z0-9-]*" autofocus><div class="hint">Lowercase letters, digits and hyphens.</div></div>
          <div class="field"><label>Email</label><input type="email" name="email" value="${v.email ?? ''}" required></div>
          <div class="field"><label>Display name <span class="muted">(optional)</span></label><input type="text" name="display_name" value="${v.display_name ?? ''}"></div>
          <div class="field"><label>Password</label><input type="password" name="password" required minlength="8" autocomplete="new-password"><div class="hint">At least 8 characters.</div></div>
          <button class="btn primary" style="width:100%;justify-content:center">Create account</button>
        </form>
      </div></div>
      <p class="mt-2" style="text-align:center">Already have an account? <a href="/login">Sign in</a>.</p>
    </div>`,
  })
}

authRoutes.get('/register', async (c) => {
  const ctx = c.get('ctx')
  if (c.get('user')) return c.redirect('/')
  if (!ctx.config.allowRegistration && (await countUsers(ctx)) > 0) {
    setFlash(c, 'warn', 'Self-registration is disabled. Ask an administrator for an account.')
    return c.redirect('/login')
  }
  return registerForm(c)
})

authRoutes.post('/register', async (c) => {
  const ctx = c.get('ctx')
  const body = await c.req.parseBody()
  const values = Object.fromEntries(Object.entries(body).map(([k, v]) => [k, String(v)]))
  const existing = await countUsers(ctx)
  if (!ctx.config.allowRegistration && existing > 0)
    throw new HttpError(403, 'Self-registration is disabled')
  try {
    // The very first account becomes a site administrator.
    const user = await createUser(ctx, {
      username: values.username ?? '',
      email: values.email ?? '',
      password: values.password ?? '',
      displayName: values.display_name ?? null,
      isAdmin: existing === 0,
    })
    if (existing === 0)
      setFlash(c, 'success', 'Welcome! As the first user you have been made a site administrator.')
    return startSession(c, user.id, '/')
  } catch (err) {
    if (err instanceof HttpError) {
      const res = await registerForm(c, { error: err.message, values })
      return new Response(res.body, { status: err.status, headers: res.headers })
    }
    throw err
  }
})

// ---- Microsoft Entra ID (OIDC) ----

const OIDC_COOKIE = 'cairn_oidc'

authRoutes.get('/login/azure', (c) => {
  const ctx = c.get('ctx')
  const cfg = ctx.config.azureAuth
  if (!cfg) throw new HttpError(404, 'Microsoft sign-in is not configured')
  const redirectUri = `${ctx.config.baseUrl}/login/azure/callback`
  const { url, state, verifier } = buildAuthorizeUrl(cfg, redirectUri)
  const next = safeNext(c.req.query('next'))
  setCookie(c, OIDC_COOKIE, JSON.stringify({ state, verifier, next }), {
    path: '/login/azure',
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecure(c),
    maxAge: 600,
  })
  return c.redirect(url)
})

authRoutes.get('/login/azure/callback', async (c) => {
  const ctx = c.get('ctx')
  const cfg = ctx.config.azureAuth
  if (!cfg) throw new HttpError(404, 'Microsoft sign-in is not configured')
  const raw = getCookie(c, OIDC_COOKIE)
  deleteCookie(c, OIDC_COOKIE, { path: '/login/azure' })
  let saved: { state: string; verifier: string; next: string } | null = null
  try {
    saved = raw ? JSON.parse(raw) : null
  } catch {}
  const err = c.req.query('error')
  if (err) {
    setFlash(c, 'error', `Microsoft sign-in failed: ${c.req.query('error_description') ?? err}`)
    return c.redirect('/login')
  }
  const code = c.req.query('code')
  const state = c.req.query('state')
  if (!saved || !code || !state || state !== saved.state) {
    setFlash(c, 'error', 'Sign-in session expired or was tampered with. Please try again.')
    return c.redirect('/login')
  }
  try {
    const claims = await exchangeCode(
      cfg,
      code,
      saved.verifier,
      `${ctx.config.baseUrl}/login/azure/callback`,
    )
    const user = await resolveAzureUser(ctx, cfg, claims)
    return startSession(c, user.id, saved.next)
  } catch (e) {
    ctx.log.warn('azure sign-in failed', { err: e })
    setFlash(
      c,
      'error',
      e instanceof HttpError ? e.message : 'Microsoft sign-in failed. Please try again.',
    )
    return c.redirect('/login')
  }
})
