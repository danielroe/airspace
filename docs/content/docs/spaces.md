# spaces

Anything in your repo is public straight away, which is no good for drafts. A [permissioned space](https://github.com/bluesky-social/proposals/tree/main/0016-permissioned-data) is a private area of the same repo, using the same collections and schemas.

> [!WARNING]
> Spaces are experimental. They need a PDS running the `@atproto/pds` [spaces alpha](https://atproto.com/blog/atproto-spaces-alpha). Hosted PDSes, including `bsky.social`, do not support them yet. The API may change.

## drafting and publishing

Declare a space with `space([...])` and `defineSpace`, as in [your content model](/docs/model). Its collections then have the same API public ones do:

```ts
await airspace.workspace.manage.ensure() // before the first write, once per space
const draft = await airspace.workspace.projects.create({ name: 'Not public yet', category: ref, createdAt: now })

await airspace.workspace.projects.publish(draft.rkey) // copies to the public repo at the same key
await airspace.workspace.projects.publish(draft.rkey, { transform: value => ({ ...value, publishedAt: now }) })
await airspace.workspace.projects.publish(draft.rkey, { ifMatch: draft.cid })

await airspace.workspace.projects.publish(draft.rkey, { move: true }) // and drop the draft
await airspace.workspace.projects.publish(draft.rkey, { to: airspace.review.projects }) // into another space instead
await airspace.projects.delete(draft.rkey) // unpublish

const live = await airspace.workspace.projects.published() // keys that exist in both
await airspace.workspace.supported() // false on most PDSes today, needs no session
```

A published copy is identical to its draft, down to the content hash, so `ifMatch: draft.cid` means "only if nobody has edited the public record since". Pointers between drafts are stored as plain AT URIs, so a published copy keeps them.

`to` takes another client of the same collection, in this airspace: publishing `projects` into `categories` throws. Space writes take no swap parameter, so `ifMatch` with a space target throws too. `move` is a write followed by a delete rather than one operation, and nothing rolls the write back if the delete fails. A draft edited while the write is in flight is kept, and `move` throws [`ConflictError`](/docs/errors).

Without support, a space call throws [`SpacesUnsupportedError`](/docs/errors).

## managing a space

`airspace.workspace.manage` creates a space and sets who can see it. A space has one policy:

- `{ type: 'personal' }` is for data only you should see, such as drafts or bookmarks. This is the default.
- `{ type: 'member' }` gives access by member list. `publicRead` and `publicWrite` open it to everyone, and `allowedApps` limits reads to those OAuth client IDs.
- `{ type: 'managed', managingApp: 'did:web:example.com#app' }` asks a managing app about every read and write.

```ts
await airspace.workspace.manage.ensure({ policy: { type: 'member' } }) // or `ensure()` for a personal space
await airspace.workspace.manage.update({ type: 'member', publicRead: true }) // replaces the whole policy
await airspace.workspace.manage.members.add(did) // read and write, unless you pass { read, write }
await airspace.workspace.manage.members.list() // [{ did, read, write }]

await airspace.workspace.manage.exists() // is the space there at all?
await airspace.workspace.manage.info() // { uri, policy }, or `null` until `ensure()`
```

Call `ensure()` before the first write, even to your own space: writing to a space that doesn't exist fails. An existing space keeps its policy. `update()` replaces the policy wholesale, and switching to another type discards the old one's state, such as the member list.

Space URIs look like `at:space/{did}/{type}/{skey}`, and a record in a space adds `/{author}/{collection}/{rkey}`. URIs in the earlier alpha form, `at://{did}/space/...`, are read as their `at:space/` equivalent.

Spaces refuse app password sessions. Use OAuth, or log in with the account password for scripts.

Over OAuth each operation is a separate grant, asked for with `manage` in [`scopesFor`](/docs/oauth): `update()`, `members.add()` and `members.remove()` need `update`, and `delete()` needs `delete`.

> [!WARNING]
> Blobs uploaded into a space are currently readable through the public `sync.getBlob` endpoint ([atproto#5435](https://github.com/bluesky-social/atproto/issues/5435)). Don't put images in a space that you'd mind being seen.
