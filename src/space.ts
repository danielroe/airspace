import type { Client } from '@atproto/lex-client'
import type { DidString, RecordSchema } from '@atproto/lex-schema'
import type { Backend, RawRecord, SpaceUri, WriteRef } from './backend.ts'
import type { Space } from './model.ts'
import { XrpcResponseError } from '@atproto/lex-client'
import { LexValidationError } from '@atproto/lex-schema'
import { isNotFound, PAGE, paginate, readOnly, scoped, spaceUri } from './backend.ts'
import { cidFromBlob } from './blob.ts'
import { AirspaceError, SpacesUnsupportedError, ValidationError } from './errors.ts'
import { com } from './lex/index.ts'

/** A client that reports a failing space call as `SpacesUnsupportedError` when the PDS has no spaces. */
export function guardSpaces(client: Client, service: string, supported: () => Promise<boolean>): Client {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (property !== 'call' || typeof value !== 'function')
        return value
      return async (...args: Parameters<Client['call']>) => {
        try {
          return await (value as Client['call']).apply(target, args)
        }
        catch (err) {
          // A refused credential says nothing about space support; `AuthMissing` on an authenticated call means no route.
          const auth = err instanceof XrpcResponseError && (err.status === 403 || (err.status === 401 && err.error !== 'AuthMissing'))
          if (err instanceof XrpcResponseError && !auth && !await supported())
            throw new SpacesUnsupportedError(service, { cause: err })
          throw err
        }
      }
    },
  })
}

export interface SpaceBackendOptions {
  space: SpaceUri
  repo: DidString
  service: string
  client?: Client
}

// The PDS cannot validate third-party lexicons in spaces (atproto#5433).
export function createSpaceBackend({ space, repo, service, client }: SpaceBackendOptions): Backend {
  const require = (): Client => {
    if (!client)
      throw readOnly('use spaces')
    return client
  }
  const parse = (schema: RecordSchema, raw: RawRecord): RawRecord => {
    try {
      return { uri: raw.uri, cid: raw.cid, value: schema.parse(raw.value) }
    }
    catch (err) {
      if (err instanceof LexValidationError)
        throw new ValidationError(`${schema.$type}/${raw.uri.slice(raw.uri.lastIndexOf('/') + 1)}`, err)
      throw err
    }
  }

  const page: Backend['page'] = async (schema, { limit, cursor, reverse, unvalidated } = {}) => {
    if (reverse)
      throw new AirspaceError('Spaces cannot list records in reverse, because `com.atproto.space.listRecords` has no `reverse` option.')
    const res = await scoped(() => require().call(com.atproto.space.listRecords, { space, repo, collection: schema.$type, limit: limit ?? PAGE, cursor }))
    return {
      records: res.records.filter(r => r.value).map((r) => {
        const raw = { uri: `${space}/${repo}/${r.collection}/${r.rkey}`, cid: r.cid, value: r.value }
        return unvalidated ? raw : parse(schema, raw)
      }),
      cursor: res.cursor,
    }
  }

  return {
    repo,
    location: `${space}/${repo}`,
    blobUrl: (blob) => {
      const cid = cidFromBlob(blob)
      if (!cid)
        return null
      return `${service.replace(/\/$/, '')}/xrpc/com.atproto.space.getBlob?space=${encodeURIComponent(space)}&repo=${encodeURIComponent(repo)}&cid=${encodeURIComponent(cid)}`
    },
    async get(schema, rkey) {
      try {
        const res = await scoped(() => require().call(com.atproto.space.getRecord, { space, repo, collection: schema.$type, rkey }))
        return parse(schema, res as RawRecord)
      }
      catch (err) {
        if (isNotFound(err))
          return null
        throw err
      }
    },
    page,
    list: (schema, { limit, unvalidated } = {}) => paginate(page, schema, limit, unvalidated),
    async create(schema, record, rkey): Promise<WriteRef> {
      return await scoped(() => require().call(com.atproto.space.createRecord, { space, repo, collection: schema.$type, rkey, record }))
    },
    async put(schema, rkey, record): Promise<WriteRef> {
      return await scoped(() => require().call(com.atproto.space.putRecord, { space, repo, collection: schema.$type, rkey, record }))
    },
    async delete(schema, rkey) {
      await scoped(() => require().call(com.atproto.space.deleteRecord, { space, repo, collection: schema.$type, rkey }))
    },
    async batch(writes) {
      const res = await scoped(() => require().call(com.atproto.space.applyWrites, {
        space,
        repo,
        writes: writes.map(({ operation, schema, rkey, value }) => {
          const op = { collection: schema.$type, rkey, value } as any
          return operation === 'create' ? com.atproto.space.applyWrites.create.build(op) : operation === 'put' ? com.atproto.space.applyWrites.update.build(op) : com.atproto.space.applyWrites.delete.build(op)
        }),
      }))
      return (res.results ?? []).map(result => 'uri' in result ? { uri: result.uri, cid: result.cid } : undefined)
    },
  }
}

/** Only the space's authority (and the apps it authorizes) reads it, and no other writers are tracked. */
export interface PersonalSpacePolicy {
  type: 'personal'
}

/** Access by member list, optionally opened to everyone for reads or writes. */
export interface MemberSpacePolicy {
  type: 'member'
  /** Anyone may read the space, not only members with read access. */
  publicRead: boolean
  /** Any account's writes are tracked, except members without write access. */
  publicWrite: boolean
  /** When set, only these apps (by OAuth client ID) may read the space. */
  allowedApps?: readonly string[]
  /** Publish the policy as a `com.atproto.space.policy` record in the space. */
  publishPolicy: boolean
  /** Publish the member list as `com.atproto.memberspace.member` records in the space. */
  publishMembers: boolean
}

/** Every read and write decision is deferred to a managing app. */
export interface ManagedSpacePolicy {
  type: 'managed'
  /** The managing app's service, as `did#serviceId`. */
  managingApp: string
  /** Publish the policy as a `com.atproto.space.policy` record in the space. */
  publishPolicy: boolean
}

export type SpacePolicy = PersonalSpacePolicy | MemberSpacePolicy | ManagedSpacePolicy

/** A policy to apply. Omitted flags default to `false`. */
export type SpacePolicyInput
  = | PersonalSpacePolicy
    | ({ type: 'member' } & Partial<Omit<MemberSpacePolicy, 'type'>>)
    | ({ type: 'managed', managingApp: string } & Partial<Omit<ManagedSpacePolicy, 'type' | 'managingApp'>>)

export interface SpaceInfo {
  uri: SpaceUri
  policy: SpacePolicy
}

export interface EnsureSpaceOptions {
  /** The policy to create the space with. Defaults to a member list with no members. */
  policy?: SpacePolicyInput
}

/** A member of a space, and which halves of the member-list policy they satisfy. */
export interface SpaceMember {
  did: DidString
  read: boolean
  write: boolean
}

export type SpaceMemberAccess = Partial<Omit<SpaceMember, 'did'>>

const DEFAULT_POLICY: SpacePolicyInput = { type: 'member' }

function normalizePolicy(policy: SpacePolicyInput): SpacePolicy {
  if (policy.type === 'personal')
    return { type: 'personal' }
  if (policy.type === 'managed')
    return { type: 'managed', managingApp: policy.managingApp, publishPolicy: policy.publishPolicy ?? false }
  return {
    type: 'member',
    publicRead: policy.publicRead ?? false,
    publicWrite: policy.publicWrite ?? false,
    ...(policy.allowedApps ? { allowedApps: [...policy.allowedApps] } : {}),
    publishPolicy: policy.publishPolicy ?? false,
    publishMembers: policy.publishMembers ?? false,
  }
}

function policyToLex(input: SpacePolicyInput) {
  const policy = normalizePolicy(input)
  if (policy.type === 'personal')
    return com.atproto.personalspace.policy.$build({})
  if (policy.type === 'managed')
    return com.atproto.managedspace.policy.$build({ managingApp: policy.managingApp as `did:${string}`, publishPolicy: policy.publishPolicy })
  return com.atproto.memberspace.policy.$build({
    publicRead: policy.publicRead,
    publicWrite: policy.publicWrite,
    ...(policy.allowedApps ? { allowedApps: [...policy.allowedApps] as `${string}:${string}`[] } : {}),
    publishPolicy: policy.publishPolicy,
    publishMembers: policy.publishMembers,
  })
}

function policyFromLex(value: { $type?: string } & Record<string, unknown>): SpacePolicy {
  if (com.atproto.personalspace.policy.$isTypeOf(value))
    return { type: 'personal' }
  if (com.atproto.managedspace.policy.$isTypeOf(value))
    return normalizePolicy({ type: 'managed', managingApp: String(value.managingApp), publishPolicy: value.publishPolicy === true })
  if (com.atproto.memberspace.policy.$isTypeOf(value)) {
    const apps = Array.isArray(value.allowedApps) ? value.allowedApps.map(String) : undefined
    return normalizePolicy({ type: 'member', publicRead: value.publicRead === true, publicWrite: value.publicWrite === true, allowedApps: apps, publishPolicy: value.publishPolicy === true, publishMembers: value.publishMembers === true })
  }
  throw new AirspaceError(`unsupported space policy: ${String(value.$type)}`)
}

export interface SpaceManager {
  /**
   * Whether the space holds any of this repo's data, or is governed by this
   * account, from `com.atproto.space.listSpaces`.
   */
  exists: () => Promise<boolean>
  /** The space's policy, or `null` when the space has not been created. */
  info: () => Promise<SpaceInfo | null>
  /** Create the space unless it exists. An existing space keeps its policy. */
  ensure: (options?: EnsureSpaceOptions) => Promise<SpaceInfo>
  /** Replace the space's policy. Changing its type discards the previous policy's state, such as a member list. */
  update: (policy: SpacePolicyInput) => Promise<void>
  delete: () => Promise<void>
  members: {
    list: () => Promise<SpaceMember[]>
    add: (did: DidString, access?: SpaceMemberAccess) => Promise<void>
    remove: (did: DidString) => Promise<void>
  }
}

const isError = (err: unknown, name: string): boolean => err instanceof XrpcResponseError && err.error === name

/** Space lifecycle and member list management for a space anchored on the session's DID. */
export function createSpaceManager(space: Space, authority: DidString, client: Client | undefined): SpaceManager {
  const uri = spaceUri(authority, space.type, space.skey)
  const require = (): Client => {
    if (!client)
      throw readOnly('manage spaces')
    return client
  }

  async function info(): Promise<SpaceInfo | null> {
    try {
      const res = await require().call(com.atproto.space.getSpace, { space: uri })
      return { uri, policy: policyFromLex(res.policy as { $type?: string } & Record<string, unknown>) }
    }
    catch (err) {
      if (isError(err, 'SpaceNotFound'))
        return null
      throw err
    }
  }

  async function exists(): Promise<boolean> {
    let cursor: string | undefined
    do {
      const res = await require().call(com.atproto.space.listSpaces, { spaceType: space.type as `${string}.${string}.${string}`, spaceDid: authority, limit: PAGE, cursor })
      if (res.spaces.some(view => view.space === uri))
        return true
      cursor = res.cursor
    } while (cursor)
    return false
  }

  return {
    exists,
    info,
    async ensure(options = {}) {
      const existing = await info()
      if (existing)
        return existing
      const policy = options.policy ?? DEFAULT_POLICY
      try {
        await require().call(com.atproto.space.createSpace, {
          spaceType: space.type as `${string}.${string}.${string}`,
          skey: space.skey,
          policy: policyToLex(policy),
        })
      }
      catch (err) {
        if (isError(err, 'SpaceAlreadyExists')) {
          const raced = await info()
          if (raced)
            return raced
        }
        throw err
      }
      return { uri, policy: normalizePolicy(policy) }
    },
    async update(policy) {
      await require().call(com.atproto.space.updateSpace, { space: uri, policy: policyToLex(policy) })
    },
    async delete() {
      await require().call(com.atproto.space.deleteSpace, { space: uri })
    },
    members: {
      async list() {
        const out: SpaceMember[] = []
        let cursor: string | undefined
        do {
          const res = await require().call(com.atproto.memberspace.listMembers, { space: uri, limit: PAGE, cursor })
          out.push(...res.members.map(m => ({ did: m.did, read: m.read, write: m.write })))
          cursor = res.cursor
        } while (cursor)
        return out
      },
      async add(did, access = {}) {
        await require().call(com.atproto.memberspace.putMembers, { space: uri, members: [{ did, read: access.read ?? true, write: access.write ?? true }] })
      },
      async remove(did) {
        await require().call(com.atproto.memberspace.removeMembers, { space: uri, dids: [did] })
      },
    },
  }
}
