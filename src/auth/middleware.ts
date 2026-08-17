import type { MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Ctx, Env } from '../http.ts'
import { randomToken, tokenKind } from '../lib/crypto.ts'
import { forbidden, HttpError, notFound, unauthorized } from '../lib/errors.ts'
import { getRepoByPath, permAtLeast, repoPermission } from '../services/repos.ts'
import { getSessionUser } from '../services/sessions.ts'
import { authenticateAccessToken } from '../services/tokens.ts'
import type { Permission, UserRow } from '../services/types.ts'
import { authenticatePassword } from '../services/users.ts'

export const SESSION_COOKIE = 'cairn_session'
export const CSRF_COOKIE = 'cairn_csrf'
export const FLASH_COOKIE = 'cairn_flash'

export function isSecure(c: Ctx): boolean {
  const ctx = c.get('ctx')
  return ctx.config.baseUrl.startsWith('https://') || c.req.header('x-forwarded-proto') === 'https'
}

/** Resolves the session cookie, CSRF double-submit cookie, and flash message. */
export const sessionMiddleware: MiddlewareHandler<Env> = async (c, next) => {
  const ctx = c.get('ctx')
  c.set('user', null)
  c.set('sessionId', null)
  c.set('authMethod', null)
  const sid = getCookie(c, SESSION_COOKIE)
  if (sid) {
    const user = await getSessionUser(ctx, sid)
    if (user) {
      c.set('user', user)
      c.set('sessionId', sid)
      c.set('authMethod', 'session')
    }
  }
  let csrf = getCookie(c, CSRF_COOKIE)
  if (!csrf || csrf.length < 20) {
    csrf = randomToken(24)
    setCookie(c, CSRF_COOKIE, csrf, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure: isSecure(c),
      maxAge: 60 * 60 * 24 * 365,
    })
  }
  c.set('csrf', csrf)
  const rawFlash = getCookie(c, FLASH_COOKIE)
  c.set('flash', null)
  if (rawFlash) {
    try {
      const parsed = JSON.parse(rawFlash)
      if (parsed && typeof parsed.message === 'string')
        c.set('flash', { kind: parsed.kind ?? 'info', message: parsed.message })
    } catch {}
    deleteCookie(c, FLASH_COOKIE, { path: '/' })
  }
  await next()
}

export function setFlash(
  c: Ctx,
  kind: 'error' | 'success' | 'info' | 'warn',
  message: string,
): void {
  setCookie(c, FLASH_COOKIE, JSON.stringify({ kind, message }), {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecure(c),
    maxAge: 60,
  })
}

/** Reject state-changing form posts without a valid double-submit CSRF token. */
export const csrfProtect: MiddlewareHandler<Env> = async (c, next) => {
  const method = c.req.method
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next()
  const ct = c.req.header('content-type') ?? ''
  if (!/application\/x-www-form-urlencoded|multipart\/form-data/.test(ct)) return next()
  const body = await c.req.parseBody()
  const token = typeof body._csrf === 'string' ? body._csrf : ''
  if (!token || token !== c.get('csrf'))
    throw forbidden('Invalid CSRF token — reload the page and try again')
  return next()
}

/**
 * Token authentication for /api and git endpoints: `Authorization: Bearer <pat>` or
 * `Basic base64(user:pat|password)`. Only personal access tokens / passwords resolve to a user here;
 * runner and job tokens are handled by their own routes.
 */
export const tokenAuth: MiddlewareHandler<Env> = async (c, next) => {
  const ctx = c.get('ctx')
  if (c.get('user')) return next()
  const header = c.req.header('authorization')
  if (!header) return next()
  const [scheme, value] = header.split(/\s+/, 2)
  if (!scheme || !value) return next()
  let user: UserRow | null = null
  if (scheme.toLowerCase() === 'bearer') {
    if (tokenKind(value) === 'pat') user = await authenticateAccessToken(ctx, value)
    if (user) c.set('authMethod', 'token')
  } else if (scheme.toLowerCase() === 'basic') {
    const decoded = Buffer.from(value, 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    const username = idx >= 0 ? decoded.slice(0, idx) : decoded
    const secret = idx >= 0 ? decoded.slice(idx + 1) : ''
    if (secret) {
      if (tokenKind(secret) === 'pat') {
        user = await authenticateAccessToken(ctx, secret)
        // If a username was supplied alongside a token it must match (x-access-token is a wildcard).
        if (
          user &&
          username &&
          username !== 'x-access-token' &&
          username.toLowerCase() !== user.username
        )
          user = null
      } else if (username) {
        user = await authenticatePassword(ctx, username, secret)
      }
      if (user) c.set('authMethod', 'basic')
    }
  }
  if (!user) throw unauthorized('Bad credentials')
  c.set('user', user)
  return next()
}

export function wantsHtml(c: Ctx): boolean {
  if (c.req.path.startsWith('/api/')) return false
  const accept = c.req.header('accept') ?? ''
  return accept.includes('text/html') || accept === '' || accept.includes('*/*')
}

export const requireUser: MiddlewareHandler<Env> = async (c, next) => {
  if (!c.get('user')) {
    if (wantsHtml(c) && c.req.method === 'GET') {
      return c.redirect(
        `/login?next=${encodeURIComponent(c.req.path + (c.req.query() && Object.keys(c.req.query()).length ? `?${new URLSearchParams(c.req.query()).toString()}` : ''))}`,
      )
    }
    throw unauthorized()
  }
  return next()
}

export const requireAdmin: MiddlewareHandler<Env> = async (c, next) => {
  const user = c.get('user')
  if (!user) {
    if (wantsHtml(c) && c.req.method === 'GET')
      return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`)
    throw unauthorized()
  }
  if (!user.is_admin) throw forbidden('Administrator access required')
  return next()
}

/** Loads :owner/:repo, computes the viewer's permission and enforces a minimum. */
export function withRepo(min: Permission = 'read'): MiddlewareHandler<Env> {
  return async (c, next) => {
    const ctx = c.get('ctx')
    const owner = c.req.param('owner') ?? ''
    let name = c.req.param('repo') ?? ''
    if (name.endsWith('.git')) name = name.slice(0, -4)
    const repo = await getRepoByPath(ctx, owner, name)
    if (!repo) throw notFound('Repository not found')
    const user = c.get('user')
    const perm = await repoPermission(ctx, repo, user)
    if (perm === 'none') {
      // Hide private repos from strangers; invite anonymous users to sign in.
      if (!user) {
        if (wantsHtml(c) && c.req.method === 'GET')
          return c.redirect(`/login?next=${encodeURIComponent(c.req.path)}`)
        throw unauthorized()
      }
      throw notFound('Repository not found')
    }
    if (!permAtLeast(perm, min)) {
      throw min === 'admin'
        ? forbidden('You need admin access to this repository')
        : forbidden('You need write access to this repository')
    }
    c.set('repo', repo)
    c.set('perm', perm)
    return next()
  }
}

export function assertPerm(c: Ctx, min: Permission): void {
  if (!permAtLeast(c.get('perm'), min)) throw forbidden()
}

export { HttpError }
