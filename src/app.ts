import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { gitRoutes } from './api/git.ts'
import { runnerApi } from './api/runner.ts'
import { apiV1 } from './api/v1.ts'
import { csrfProtect, sessionMiddleware, tokenAuth, wantsHtml } from './auth/middleware.ts'
import { installCiTriggers } from './ci/trigger.ts'
import type { AppContext } from './context.ts'
import type { Env } from './http.ts'
import { HttpError } from './lib/errors.ts'
import { RESERVED_NAMES } from './services/users.ts'
import { adminRoutes } from './web/admin.ts'
import { authRoutes } from './web/auth.ts'
import { dashboardRoutes } from './web/dashboard.ts'
import { errorPage } from './web/layout.ts'
import { orgRoutes } from './web/org.ts'
import { profileRoutes } from './web/profile.ts'
import { repoRoutes } from './web/repo.ts'
import { userSettingsRoutes } from './web/user-settings.ts'

const STATIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web', 'static')

export function createApp(ctx: AppContext): Hono<Env> {
  installCiTriggers(ctx)
  const app = new Hono<Env>()

  app.use('*', async (c, next) => {
    c.set('ctx', ctx)
    const start = Date.now()
    await next()
    if (ctx.config.requestLog && !c.req.path.startsWith('/static/')) {
      ctx.log.info('request', {
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms: Date.now() - start,
      })
    }
  })

  app.get('/healthz', (c) => c.text('ok'))
  app.get('/readyz', async (c) => {
    try {
      await ctx.db.query('select 1')
      return c.text('ok')
    } catch (err) {
      ctx.log.error('readiness check failed', { err })
      return c.text('database unavailable', 503)
    }
  })
  app.get('/metrics', async (c) => {
    const { ciStats } = await import('./ci/runs.ts')
    const stats = await ciStats(ctx)
    const lines = ['# TYPE cairn_ci_total gauge']
    for (const [k, v] of Object.entries(stats)) {
      const [kind, ...rest] = k.split('_')
      lines.push(`cairn_ci_total{kind="${kind}",status="${rest.join('_')}"} ${v}`)
    }
    return c.text(`${lines.join('\n')}\n`, 200, { 'content-type': 'text/plain; version=0.0.4' })
  })

  app.use(
    '/static/*',
    serveStatic({
      root: path.relative(process.cwd(), STATIC_DIR) || '.',
      rewriteRequestPath: (p) => p.replace(/^\/static/, ''),
      onFound: (_p, c) => c.header('Cache-Control', 'public, max-age=3600'),
    }),
  )

  // Git smart HTTP (token/basic auth, no cookies, no CSRF).
  app.route('/:owner/:repo/', gitRoutes)

  // Runner protocol and JSON API (bearer tokens).
  app.route('/api/v1/runners', runnerApi)
  app.use('/api/*', sessionMiddleware, tokenAuth)
  app.route('/api/v1', apiV1)

  // Web UI: cookie session + CSRF on form posts.
  app.use('*', sessionMiddleware, csrfProtect)
  app.route('/', authRoutes)
  app.route('/', dashboardRoutes)
  app.route('/settings', userSettingsRoutes)
  app.route('/admin', adminRoutes)
  app.route('/orgs', orgRoutes)
  app.route('/:owner/:repo', repoRoutes)
  app.route('/', profileRoutes)

  app.notFound((c) => {
    if (wantsHtml(c)) return errorPage(c, 404, 'Page not found')
    return c.json({ error: 'not_found', message: 'Not found' }, 404)
  })

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      if (wantsHtml(c) && c.req.method === 'GET') return errorPage(c, err.status, err.message)
      if (wantsHtml(c)) {
        // Form posts: show the error on a page rather than raw JSON.
        return errorPage(c, err.status, err.message)
      }
      return c.json(
        { error: err.code, message: err.message, details: err.details ?? undefined },
        err.status as 400,
      )
    }
    ctx.log.error('unhandled error', { path: c.req.path, err })
    if (wantsHtml(c)) return errorPage(c, 500, 'Something went wrong')
    return c.json({ error: 'internal', message: 'Internal server error' }, 500)
  })

  return app
}

export function isReservedOwner(name: string): boolean {
  return RESERVED_NAMES.has(name.toLowerCase())
}
