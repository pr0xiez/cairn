#!/usr/bin/env node
import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { startReaper } from './ci/scheduler.ts'
import { loadConfig } from './config.ts'
import { createContext } from './context.ts'
import { createLogger } from './lib/log.ts'
import { ensureBootstrapAdmin } from './services/users.ts'

const config = loadConfig()
const log = createLogger(config.logLevel)
if (config.secretKeyGenerated) {
  log.warn(
    'generated a new CAIRN_SECRET_KEY and stored it in the data directory — set CAIRN_SECRET_KEY explicitly in production',
  )
}
const ctx = await createContext({ config, log })
try {
  await ensureBootstrapAdmin(ctx)
} catch (err) {
  log.error('could not create bootstrap admin from CAIRN_ADMIN_USER/CAIRN_ADMIN_PASSWORD', { err })
  process.exit(1)
}
const app = createApp(ctx)
const stopReaper = startReaper(ctx)

const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: config.host,
    // Large git pushes/fetches can legitimately take a long time; only bound the header phase.
    serverOptions: { requestTimeout: 0, headersTimeout: 60_000, keepAliveTimeout: 75_000 },
  },
  (info) => {
    log.info('cairn listening', {
      url: `http://${info.address}:${info.port}`,
      baseUrl: config.baseUrl,
      db: ctx.db.kind,
      storage: ctx.storage.kind,
      repos: config.reposDir,
    })
  },
)

let shuttingDown = false
async function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  log.info('shutting down', { signal })
  stopReaper()
  server.close()
  await ctx.close()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
