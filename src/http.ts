import type { HttpBindings } from '@hono/node-server'
import type { Context } from 'hono'
import type { AppContext } from './context.ts'
import type { Permission, RepoWithOwner, RunnerRow, UserRow } from './services/types.ts'

export type AuthMethod = 'session' | 'token' | 'basic' | 'runner' | 'job' | null

export interface Variables {
  ctx: AppContext
  user: UserRow | null
  sessionId: string | null
  authMethod: AuthMethod
  csrf: string
  flash: { kind: 'error' | 'success' | 'info' | 'warn'; message: string } | null
  repo: RepoWithOwner
  perm: Permission
  org: UserRow
  runner: RunnerRow
}

export type Env = { Bindings: HttpBindings; Variables: Variables }
export type Ctx = Context<Env>
