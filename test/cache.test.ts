import { afterEach, expect, it, vi } from 'vitest'
import { createAirspace, defineCollection } from '../src/index.ts'
import { projectCategory } from './fixtures/lex.ts'

afterEach(() => vi.unstubAllGlobals())

function setup(ttl: number) {
  const request = vi.fn(async () => Response.json({ records: [] }))
  vi.stubGlobal('fetch', request)
  const airspace = createAirspace({
    identity: { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', service: 'https://pds.example.com' },
    collections: {
      categories: defineCollection(projectCategory),
    },
    cache: { ttl },
  })
  return { airspace, request }
}

it('keeps a replacement cached when an invalidated read fails later', async () => {
  const { airspace, request } = setup(60_000)
  let fail!: (error: Error) => void
  request.mockReturnValueOnce(new Promise<Response>((_, reject) => {
    fail = reject
  }))

  const first = airspace.categories.list()
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  airspace.invalidate()
  await airspace.categories.list()
  fail(new Error('offline'))
  await expect(first).rejects.toThrow()

  await airspace.categories.list()
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps sharing the new in-flight read when the invalidated read succeeds without a ttl', async () => {
  const { airspace, request } = setup(0)
  let finishFirst!: (value: Response) => void
  let finishSecond!: (value: Response) => void
  request.mockReturnValueOnce(new Promise<Response>((resolve) => {
    finishFirst = resolve
  }))
  request.mockReturnValueOnce(new Promise<Response>((resolve) => {
    finishSecond = resolve
  }))

  const first = airspace.categories.list()
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  airspace.invalidate()
  const replacement = airspace.categories.list()
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  finishFirst(Response.json({ records: [] }))
  await first

  const shared = airspace.categories.list()
  finishSecond(Response.json({ records: [] }))
  await Promise.all([replacement, shared])
  expect(request).toHaveBeenCalledTimes(2)
})
