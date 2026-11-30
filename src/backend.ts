import type { Client } from '@atproto/lex-client'
import type { LexMap } from '@atproto/lex-data'
import type { DidString, RecordSchema } from '@atproto/lex-schema'
import { XrpcResponseError } from '@atproto/lex-client'
import { blobUrl, cidFromBlob } from './blob.ts'
import { AirspaceError, ConflictError, ScopeError } from './errors.ts'
import { isDid, isHandle } from './identity.ts'

export interface RawRecord {
  uri: string
  cid: string
  value: unknown
}

export interface WriteRef {
  uri: string
  cid: string
}

/** One operation in an `applyWrites` batch; `value` is lex-encoded and validated. */
export interface BatchWrite {
  operation: 'create' | 'put' | 'delete'
  schema: RecordSchema
  rkey?: string
  value?: LexMap
}

interface PageOptions {
  limit?: number
  cursor?: string
  /** Oldest first. Records are newest first by default, because record keys are TIDs. */
  reverse?: boolean
  /** Hand back records the schema rejects, for a migration to rewrite. */
  unvalidated?: boolean
}

interface RawPage {
  records: RawRecord[]
  cursor?: string
}

/** Storage for a collection client: the public repo, or one member's repo in a space. */
export interface Backend {
  readonly repo: DidString
  /** `at://` prefix under which this backend's records live. */
  readonly location: string
  blobUrl: (blob: unknown) => string | null
  get: (schema: RecordSchema, rkey: string) => Promise<RawRecord | null>
  page: (schema: RecordSchema, options?: PageOptions) => Promise<RawPage>
  list: (schema: RecordSchema, options?: { limit?: number, unvalidated?: boolean }) => AsyncIterable<RawRecord>
  create: (schema: RecordSchema, value: LexMap, rkey?: string) => Promise<WriteRef>
  put: (schema: RecordSchema, rkey: string, value: LexMap, ifMatch?: string) => Promise<WriteRef>
  delete: (schema: RecordSchema, rkey: string, ifMatch?: string) => Promise<void>
  /** One commit for every write, in order. A delete has no ref. */
  batch: (writes: readonly BatchWrite[]) => Promise<(WriteRef | undefined)[]>
}

export function isNotFound(err: unknown): boolean {
  return err instanceof XrpcResponseError && (err.status === 404 || err.error === 'RecordNotFound')
}

/** A grant minted before a collection joined the model fails with a 403 naming the scope. */
export async function scoped<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  }
  catch (err) {
    const scope = err instanceof XrpcResponseError && err.status === 403 ? /Missing required scope "([^"]+)"/.exec(err.message)?.[1] : undefined
    throw scope ? new ScopeError(scope, { cause: err }) : err
  }
}

/** `scoped` applied to every call a client makes. */
export function scopedClient<T extends Client | undefined>(client: T): T {
  if (!client)
    return client
  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if (property !== 'call' || typeof value !== 'function')
        return value
      return (...args: Parameters<Client['call']>) => scoped(() => (value as Client['call']).apply(target, args))
    },
  }) as T
}

/** Turn the PDS's `InvalidSwap` into a typed conflict naming what was written. */
async function swapping<T>(schema: RecordSchema, rkey: string, ifMatch: string | undefined, write: () => Promise<T>): Promise<T> {
  try {
    return await scoped(write)
  }
  catch (err) {
    if (ifMatch && err instanceof XrpcResponseError && err.error === 'InvalidSwap')
      throw new ConflictError(schema.$type, rkey, ifMatch, { cause: err })
    throw err
  }
}

export const readOnly = (what = 'write'): AirspaceError => new AirspaceError(`this Airspace instance is read-only; pass a \`session\` to createAirspace to ${what}`)

export const PAGE = 100

/** Follow the cursor from a backend's `page` until the limit is reached or the records run out. */
export async function* paginate(page: Backend['page'], schema: RecordSchema, limit?: number, unvalidated?: boolean): AsyncIterable<RawRecord> {
  let cursor: string | undefined
  let left = limit
  do {
    const res = await page(schema, { limit: left === undefined ? PAGE : Math.min(left, PAGE), cursor, unvalidated })
    for (const record of res.records) {
      yield record
      if (left !== undefined && --left <= 0)
        return
    }
    cursor = res.cursor
  } while (cursor)
}

export type SpaceUri = `at:space/${string}`

export const SPACE_URI_PREFIX = 'at:space/'

/** `at:space/{authority}/{type}/{skey}` */
export function spaceUri(authority: DidString, type: string, skey: string): SpaceUri {
  return `${SPACE_URI_PREFIX}${authority}/${type}/${skey}`
}

// TODO: remove with the spaces alpha, once `@atproto/syntax` stops reading the legacy form (`fromLegacySpaceUri`).
const LEGACY_SPACE_URI = /^at:\/\/([^/?#]+)\/space\//

/** Rewrite a spaces alpha URI, `at://{did}/space/...`, as `at:space/{did}/...`. Any other string is returned as is. */
export function upgradeSpaceUri(uri: string): string {
  const m = LEGACY_SPACE_URI.exec(uri)
  return m ? `${SPACE_URI_PREFIX}${m[1]}/${uri.slice(m[0].length)}` : uri
}

const NSID = /^[a-z][a-z0-9-]{0,62}(?:\.[a-z0-9][a-z0-9-]{0,62})+\.[a-z][a-z0-9]{0,62}$/i
const RKEY = /^(?!\.\.?$)[\w.:~-]{1,512}$/

const malformed = (uri: string, what: string): AirspaceError => new AirspaceError(`malformed AT URI (${what}): ${uri}`)

export interface ParsedAtUri {
  authority: DidString
  space?: { type: string, skey: string }
  author?: DidString
  collection?: string
  rkey?: string
}

/**
 * Parse a public (`at://{did}/{collection}/{rkey}`) or space
 * (`at:space/{spaceDid}/{type}/{skey}[/{author}/{collection}/{rkey}]`) AT URI,
 * throwing on any malformed part. A space URI in the spaces alpha form,
 * `at://{spaceDid}/space/...`, is read as its `at:space/` equivalent.
 */
export function parseAtUri(input: string): ParsedAtUri {
  const uri = upgradeSpaceUri(input)
  if (uri.length > 8192)
    throw new AirspaceError(`not an AT URI: ${uri}`)
  if (uri.startsWith(SPACE_URI_PREFIX))
    return parseSpacePath(uri, uri.slice(SPACE_URI_PREFIX.length).split('/'))
  const m = /^at:\/\/([^/?#]+)(?:\/(.*))?$/.exec(uri)
  if (!m)
    throw new AirspaceError(`not an AT URI: ${uri}`)
  const authority = m[1]!
  if (!isDid(authority) && !isHandle(authority))
    throw malformed(uri, 'authority')
  const parts = m[2] === undefined ? [] : m[2].split('/')
  if (parts.some(part => !part))
    throw malformed(uri, 'empty segment')
  if (parts.length > 2)
    throw malformed(uri, 'too many segments')
  return { authority: authority as DidString, author: authority as DidString, collection: collectionAt(uri, parts[0]), rkey: rkeyAt(uri, parts[1]) }
}

function collectionAt(uri: string, collection: string | undefined): string | undefined {
  if (collection !== undefined && !NSID.test(collection))
    throw malformed(uri, 'collection')
  return collection
}

function rkeyAt(uri: string, rkey: string | undefined): string | undefined {
  if (rkey !== undefined && !RKEY.test(rkey))
    throw malformed(uri, 'rkey')
  return rkey
}

/** `[spaceDid, type, skey]` or `[spaceDid, type, skey, author, collection, rkey]`: no other lengths are valid. */
function parseSpacePath(uri: string, parts: string[]): ParsedAtUri {
  if (parts.some(part => !part))
    throw malformed(uri, 'empty segment')
  if (parts.length !== 3 && parts.length !== 6)
    throw new AirspaceError(`malformed space URI: ${uri}`)
  const [authority, type, skey, author, collection, rkey] = parts as [string, string, string, string?, string?, string?]
  if (!isDid(authority))
    throw malformed(uri, 'authority')
  if (!NSID.test(type) || !RKEY.test(skey))
    throw new AirspaceError(`malformed space URI: ${uri}`)
  if (author !== undefined && !isDid(author))
    throw malformed(uri, 'author')
  return { authority: authority as DidString, space: { type, skey }, author: author as DidString | undefined, collection: collectionAt(uri, collection), rkey: rkeyAt(uri, rkey) }
}

/**
 * Rewrite refs into this space as `at://author/collection/rkey`, so a
 * published copy carries its draft's refs.
 */
export function repoShapedRefs(value: LexMap, space: SpaceUri, repo: DidString): LexMap {
  const prefix = `${space}/${repo}/`
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node))
      return node.map(walk)
    if (node && typeof node === 'object' && Object.getPrototypeOf(node) === Object.prototype) {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(node)) {
        const uri = k === 'uri' && typeof v === 'string' ? upgradeSpaceUri(v) : undefined
        out[k] = uri?.startsWith(prefix) ? `at://${repo}/${uri.slice(prefix.length)}` : walk(v)
      }
      return out
    }
    return node
  }
  return walk(value) as LexMap
}

/**
 * This PDS does not host the repo. `listRecords` says so outright; `getRecord` tries to proxy to
 * whichever PDS does and reports the failure of that hop.
 */
function repoElsewhere(err: unknown): boolean {
  if (!(err instanceof XrpcResponseError))
    return false
  return err.error === 'UpstreamFailure' || (err.error === 'InvalidRequest' && /could not find repo/i.test(err.message))
}

/** Reads from `primary`, falling back to `elsewhere()` once the PDS answers that it does not host the repo. */
export function withRepoFallback(primary: Backend, elsewhere: () => Promise<Backend>): Backend {
  let active = primary
  let resolved: Promise<Backend> | undefined
  const fallback = async (): Promise<Backend> => active = await (resolved ??= elsewhere())

  const attempt = async <T>(call: (backend: Backend) => Promise<T>): Promise<T> => {
    try {
      return await call(active)
    }
    catch (err) {
      if (!repoElsewhere(err))
        throw err
      return await call(await fallback())
    }
  }

  return {
    repo: primary.repo,
    get location() { return active.location },
    blobUrl: blob => active.blobUrl(blob),
    get: (schema, rkey) => attempt(backend => backend.get(schema, rkey)),
    page: (schema, options) => attempt(backend => backend.page(schema, options)),
    async* list(schema, options) {
      let started = false
      try {
        for await (const raw of active.list(schema, options)) {
          started = true
          yield raw
        }
        return
      }
      catch (err) {
        if (started || !repoElsewhere(err))
          throw err
      }
      yield* (await fallback()).list(schema, options)
    },
    create: (schema, value, rkey) => attempt(backend => backend.create(schema, value, rkey)),
    put: (schema, rkey, value, ifMatch) => attempt(backend => backend.put(schema, rkey, value, ifMatch)),
    delete: (schema, rkey, ifMatch) => attempt(backend => backend.delete(schema, rkey, ifMatch)),
    batch: writes => attempt(backend => backend.batch(writes)),
  }
}

export interface PublicBackendOptions {
  repo: DidString
  service: string
  read: Client
  write?: Client
}

// `RecordKeyOptions<S>` does not resolve for a generic `S`, hence the casts; callers see concrete types.
export function createPublicBackend({ repo, service, read, write }: PublicBackendOptions): Backend {
  const requireWrite = (): Client => {
    if (!write)
      throw readOnly()
    return write
  }
  const page: Backend['page'] = async (schema, { limit = PAGE, cursor, reverse, unvalidated } = {}) => {
    const res = await read.list(schema, { repo, limit, cursor, reverse })
    // `listRecords` hands back a cursor even on a short final page, so an absent cursor means the last page.
    return { records: unvalidated ? res.records : res.records.filter(item => item.valid), cursor: res.records.length < limit ? undefined : res.cursor }
  }
  return {
    repo,
    location: `at://${repo}`,
    blobUrl: (blob) => {
      const cid = cidFromBlob(blob)
      return cid ? blobUrl(service, repo, cid) : null
    },
    async get(schema, rkey) {
      try {
        const res = await read.get(schema, { repo, rkey } as any)
        return { uri: res.uri, cid: res.cid ?? '', value: res.value }
      }
      catch (err) {
        if (isNotFound(err))
          return null
        throw err
      }
    },
    page,
    list: (schema, { limit, unvalidated } = {}) => paginate(page, schema, limit, unvalidated),
    async create(schema, value, rkey) {
      return await scoped(() => requireWrite().create(schema, value as any, { repo, rkey } as any))
    },
    async put(schema, rkey, value, ifMatch) {
      return await swapping(schema, rkey, ifMatch, () => requireWrite().put(schema, value as any, { repo, rkey, swapRecord: ifMatch } as any))
    },
    async delete(schema, rkey, ifMatch) {
      await swapping(schema, rkey, ifMatch, () => requireWrite().delete(schema, { repo, rkey, swapRecord: ifMatch } as any))
    },
    async batch(writes) {
      const ops = writes.map(({ operation, schema, rkey, value }) => ({
        $type: `com.atproto.repo.applyWrites#${operation === 'put' ? 'update' : operation}`,
        collection: schema.$type,
        rkey,
        value,
      }))
      const res = await scoped(() => requireWrite().applyWrites(() => ops as any, { repo }))
      return (res.body.results ?? []).map(result => 'uri' in result ? { uri: result.uri, cid: result.cid } : undefined)
    },
  }
}
