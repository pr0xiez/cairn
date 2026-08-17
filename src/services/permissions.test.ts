import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../config.ts'
import { type AppContext, createContext } from '../context.ts'
import { silentLogger } from '../lib/log.ts'
import { addOrgMember, createOrg } from './orgs.ts'
import { createRepo, repoPermission, setCollaborator } from './repos.ts'
import { createUser } from './users.ts'

let ctx: AppContext
let dir: string

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'cairn-perm-'))
  ctx = await createContext({
    config: loadConfig({ CAIRN_DATA_DIR: dir, CAIRN_SECRET_KEY: 'b'.repeat(64) }),
    memoryDb: true,
    log: silentLogger,
  })
})
afterAll(async () => {
  await ctx.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('repoPermission', () => {
  it('resolves the permission matrix for users, collaborators, orgs and admins', async () => {
    const owner = await createUser(ctx, { username: 'owner', password: 'password1' })
    const stranger = await createUser(ctx, { username: 'stranger', password: 'password1' })
    const reader = await createUser(ctx, { username: 'reader', password: 'password1' })
    const admin = await createUser(ctx, {
      username: 'siteadmin',
      password: 'password1',
      isAdmin: true,
    })
    const priv = await createRepo(ctx, { ownerId: owner.id, name: 'priv', isPrivate: true })
    const pub = await createRepo(ctx, { ownerId: owner.id, name: 'pub', isPrivate: false })
    await setCollaborator(ctx, priv.id, reader.id, 'read')

    expect(await repoPermission(ctx, priv, owner)).toBe('admin')
    expect(await repoPermission(ctx, priv, admin)).toBe('admin')
    expect(await repoPermission(ctx, priv, stranger)).toBe('none')
    expect(await repoPermission(ctx, priv, reader)).toBe('read')
    expect(await repoPermission(ctx, priv, null)).toBe('none')
    expect(await repoPermission(ctx, pub, stranger)).toBe('read')
    expect(await repoPermission(ctx, pub, null)).toBe('none') // anonymous read disabled by default

    const org = await createOrg(ctx, { name: 'acme', creatorId: owner.id })
    const member = await createUser(ctx, { username: 'member', password: 'password1' })
    await addOrgMember(ctx, org.id, 'member', 'member')
    const orgRepo = await createRepo(ctx, { ownerId: org.id, name: 'tools', isPrivate: true })
    expect(await repoPermission(ctx, orgRepo, owner)).toBe('admin') // org owner
    expect(await repoPermission(ctx, orgRepo, member)).toBe('write')
    expect(await repoPermission(ctx, orgRepo, stranger)).toBe('none')
    await setCollaborator(ctx, orgRepo.id, member.id, 'admin')
    expect(await repoPermission(ctx, orgRepo, member)).toBe('admin')
  })

  it('validates usernames and repo names', async () => {
    await expect(createUser(ctx, { username: 'Admin', password: 'password1' })).rejects.toThrow(
      /reserved/,
    )
    await expect(createUser(ctx, { username: 'bad name', password: 'password1' })).rejects.toThrow()
    await expect(createUser(ctx, { username: 'short', password: 'short' })).rejects.toThrow(
      /8 characters/,
    )
    const u = await createUser(ctx, { username: 'validuser', password: 'password1' })
    await expect(createRepo(ctx, { ownerId: u.id, name: 'bad/name' })).rejects.toThrow()
    await expect(createRepo(ctx, { ownerId: u.id, name: 'x.git' })).rejects.toThrow()
    await createRepo(ctx, { ownerId: u.id, name: 'Case' })
    await expect(createRepo(ctx, { ownerId: u.id, name: 'case' })).rejects.toThrow(/already exists/)
  })
})
