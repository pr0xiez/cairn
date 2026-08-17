import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export type StorageConfig =
  | { kind: 'local'; dir: string }
  | {
      kind: 'azure'
      account: string | null
      container: string
      connectionString: string | null
    }

export interface AzureAuthConfig {
  tenantId: string
  clientId: string
  clientSecret: string
  autoCreate: boolean
  adminGroupId: string | null
  /** Restrict sign-in to these email domains (lowercase). Empty = any. */
  allowedDomains: string[]
}

export interface Config {
  port: number
  host: string
  /** Public URL, no trailing slash. Used for clone URLs and OIDC redirects. */
  baseUrl: string
  dataDir: string
  reposDir: string
  tmpDir: string
  databaseUrl: string | null
  databaseAzureAdAuth: boolean
  databaseSslRejectUnauthorized: boolean
  secretKey: Buffer
  secretKeyGenerated: boolean
  allowRegistration: boolean
  allowAnonymousRead: boolean
  admin: { username: string; password: string; email: string | null } | null
  azureAuth: AzureAuthConfig | null
  storage: StorageConfig
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  /** Seconds a runner long-poll waits for a job before returning 204. */
  longPollSeconds: number
  /** Seconds after which an in-progress job with no heartbeat is failed. */
  jobHeartbeatTimeoutSeconds: number
  /** Seconds after which a silent runner is marked offline. */
  runnerOfflineSeconds: number
  /** Default job timeout when the workflow does not set one. */
  defaultJobTimeoutMinutes: number
  /** Max bytes of a blob rendered inline in the UI. */
  maxRenderBytes: number
  /** Whether request logging is on. */
  requestLog: boolean
  /** Whether org creation is open to every user (else admins only). */
  allowOrgCreation: boolean
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === '') return dflt
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())
}

function int(v: string | undefined, dflt: number): number {
  if (v === undefined || v === '') return dflt
  // Number() (not parseInt) so "1e6"-style values from templating tools still work.
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? n : dflt
}

function deriveKey(raw: string): Buffer {
  const trimmed = raw.trim()
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, 'hex')
  return createHash('sha256').update(trimmed).digest()
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.CAIRN_DATA_DIR || './data')
  const port = int(env.PORT, 3000)
  const host = env.HOST || '0.0.0.0'
  const baseUrl = (env.CAIRN_BASE_URL || `http://localhost:${port}`).replace(/\/+$/, '')

  let secretKey: Buffer
  let secretKeyGenerated = false
  if (env.CAIRN_SECRET_KEY) {
    secretKey = deriveKey(env.CAIRN_SECRET_KEY)
  } else {
    const keyFile = path.join(dataDir, 'secret.key')
    if (existsSync(keyFile)) {
      secretKey = deriveKey(readFileSync(keyFile, 'utf8'))
    } else {
      mkdirSync(dataDir, { recursive: true })
      const hex = randomBytes(32).toString('hex')
      writeFileSync(keyFile, `${hex}\n`, { mode: 0o600 })
      secretKey = Buffer.from(hex, 'hex')
      secretKeyGenerated = true
    }
  }

  const azureAuth: AzureAuthConfig | null =
    env.CAIRN_ENTRA_TENANT_ID && env.CAIRN_ENTRA_CLIENT_ID && env.CAIRN_ENTRA_CLIENT_SECRET
      ? {
          tenantId: env.CAIRN_ENTRA_TENANT_ID,
          clientId: env.CAIRN_ENTRA_CLIENT_ID,
          clientSecret: env.CAIRN_ENTRA_CLIENT_SECRET,
          autoCreate: bool(env.CAIRN_ENTRA_AUTO_CREATE, true),
          adminGroupId: env.CAIRN_ENTRA_ADMIN_GROUP_ID || null,
          allowedDomains: (env.CAIRN_ENTRA_ALLOWED_DOMAINS || '')
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean),
        }
      : null

  const storageKind = (
    env.CAIRN_STORAGE ||
    (env.AZURE_STORAGE_ACCOUNT || env.AZURE_STORAGE_CONNECTION_STRING ? 'azure' : 'local')
  ).toLowerCase()
  const storage: StorageConfig =
    storageKind === 'azure'
      ? {
          kind: 'azure',
          account: env.AZURE_STORAGE_ACCOUNT || null,
          container: env.AZURE_STORAGE_CONTAINER || 'cairn',
          connectionString: env.AZURE_STORAGE_CONNECTION_STRING || null,
        }
      : { kind: 'local', dir: path.join(dataDir, 'storage') }

  const admin =
    env.CAIRN_ADMIN_USER && env.CAIRN_ADMIN_PASSWORD
      ? {
          username: env.CAIRN_ADMIN_USER,
          password: env.CAIRN_ADMIN_PASSWORD,
          email: env.CAIRN_ADMIN_EMAIL || null,
        }
      : null

  const logLevel = (env.CAIRN_LOG_LEVEL || 'info').toLowerCase()

  return {
    port,
    host,
    baseUrl,
    dataDir,
    reposDir: path.resolve(env.CAIRN_REPOS_DIR || path.join(dataDir, 'repos')),
    tmpDir: path.resolve(env.CAIRN_TMP_DIR || path.join(dataDir, 'tmp')),
    databaseUrl: env.DATABASE_URL || null,
    databaseAzureAdAuth: bool(env.DATABASE_AZURE_AD_AUTH, false),
    databaseSslRejectUnauthorized: bool(env.DATABASE_SSL_REJECT_UNAUTHORIZED, true),
    secretKey,
    secretKeyGenerated,
    allowRegistration: bool(env.CAIRN_ALLOW_REGISTRATION, true),
    allowAnonymousRead: bool(env.CAIRN_ALLOW_ANONYMOUS_READ, false),
    admin,
    azureAuth,
    storage,
    logLevel: (['debug', 'info', 'warn', 'error'] as const).includes(logLevel as never)
      ? (logLevel as Config['logLevel'])
      : 'info',
    longPollSeconds: int(env.CAIRN_LONG_POLL_SECONDS, 25),
    jobHeartbeatTimeoutSeconds: int(env.CAIRN_JOB_HEARTBEAT_TIMEOUT_SECONDS, 120),
    runnerOfflineSeconds: int(env.CAIRN_RUNNER_OFFLINE_SECONDS, 90),
    defaultJobTimeoutMinutes: int(env.CAIRN_DEFAULT_JOB_TIMEOUT_MINUTES, 60),
    maxRenderBytes: int(env.CAIRN_MAX_RENDER_BYTES, 1024 * 1024),
    requestLog: bool(env.CAIRN_REQUEST_LOG, true),
    allowOrgCreation: bool(env.CAIRN_ALLOW_ORG_CREATION, true),
  }
}
