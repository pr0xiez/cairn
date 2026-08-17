import { createHash } from 'node:crypto'
import { createRemoteJWKSet, type JWTPayload, jwtVerify } from 'jose'
import type { AzureAuthConfig } from '../config.ts'
import type { AppContext } from '../context.ts'
import { randomToken } from '../lib/crypto.ts'
import { forbidden, unauthorized } from '../lib/errors.ts'
import type { UserRow } from '../services/types.ts'
import {
  createUser,
  findUserByEmail,
  findUserByExternal,
  suggestUsername,
  updateUser,
} from '../services/users.ts'

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>()

function authority(tenant: string): string {
  return `https://login.microsoftonline.com/${tenant}/v2.0`
}

export function buildAuthorizeUrl(
  cfg: AzureAuthConfig,
  redirectUri: string,
): { url: string; state: string; verifier: string } {
  const state = randomToken(16)
  const verifier = randomToken(48)
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    response_mode: 'query',
    scope: 'openid profile email',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  })
  return {
    url: `https://login.microsoftonline.com/${cfg.tenantId}/oauth2/v2.0/authorize?${params}`,
    state,
    verifier,
  }
}

export interface AzureClaims extends JWTPayload {
  oid?: string
  tid?: string
  email?: string
  preferred_username?: string
  name?: string
  groups?: string[]
}

export async function exchangeCode(
  cfg: AzureAuthConfig,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<AzureClaims> {
  const res = await fetch(`https://login.microsoftonline.com/${cfg.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      scope: 'openid profile email',
    }),
  })
  if (!res.ok)
    throw unauthorized(
      `Microsoft sign-in failed (${res.status}): ${(await res.text()).slice(0, 300)}`,
    )
  const body = (await res.json()) as { id_token?: string }
  if (!body.id_token) throw unauthorized('Microsoft sign-in returned no id_token')
  const jwksUrl = `https://login.microsoftonline.com/${cfg.tenantId}/discovery/v2.0/keys`
  let jwks = jwksCache.get(jwksUrl)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUrl))
    jwksCache.set(jwksUrl, jwks)
  }
  const multiTenant = ['common', 'organizations', 'consumers'].includes(cfg.tenantId)
  const { payload } = await jwtVerify(body.id_token, jwks, {
    audience: cfg.clientId,
    ...(multiTenant ? {} : { issuer: authority(cfg.tenantId) }),
  })
  const claims = payload as AzureClaims
  if (multiTenant) {
    if (!claims.tid || claims.iss !== authority(claims.tid))
      throw unauthorized('Unexpected token issuer')
  }
  return claims
}

/** Find-or-create the local user for a verified Entra ID token. */
export async function resolveAzureUser(
  ctx: AppContext,
  cfg: AzureAuthConfig,
  claims: AzureClaims,
): Promise<UserRow> {
  const oid = claims.oid
  if (!oid) throw unauthorized('Token is missing the oid claim')
  const email = (
    claims.email ||
    (claims.preferred_username?.includes('@') ? claims.preferred_username : '') ||
    ''
  ).toLowerCase()
  if (cfg.allowedDomains.length) {
    const domain = email.split('@')[1] ?? ''
    if (!cfg.allowedDomains.includes(domain))
      throw forbidden(`Sign-in is restricted to ${cfg.allowedDomains.join(', ')} accounts`)
  }
  const shouldBeAdmin =
    !!cfg.adminGroupId && Array.isArray(claims.groups) && claims.groups.includes(cfg.adminGroupId)
  let user = await findUserByExternal(ctx, 'azure', oid)
  if (!user && email) {
    // Link an existing local account with the same verified email.
    const byEmail = await findUserByEmail(ctx, email)
    if (byEmail && byEmail.kind === 'user' && !byEmail.external_id) {
      await ctx.db.query(
        "update users set external_provider = 'azure', external_id = $2, updated_at = now() where id = $1",
        [byEmail.id, oid],
      )
      user = { ...byEmail, external_provider: 'azure', external_id: oid }
    }
  }
  if (!user) {
    if (!cfg.autoCreate)
      throw forbidden(
        'No Cairn account is linked to this Microsoft account. Ask an administrator to invite you.',
      )
    const username = await suggestUsername(
      ctx,
      email || claims.preferred_username || claims.name || 'user',
    )
    user = await createUser(ctx, {
      username,
      email: email || null,
      displayName: claims.name ?? null,
      external: { provider: 'azure', id: oid },
      isAdmin: shouldBeAdmin,
    })
    ctx.log.info('provisioned user from Entra ID', { username, email })
  } else if (cfg.adminGroupId && user.is_admin !== shouldBeAdmin) {
    user = await updateUser(ctx, user.id, { isAdmin: shouldBeAdmin })
  }
  if (!user.is_active) throw forbidden('This account is disabled')
  return user
}
