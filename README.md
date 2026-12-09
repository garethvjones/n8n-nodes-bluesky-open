# n8n-nodes-bluesky-open

Bluesky via the AT Protocol, with a fresh session on every execution.
**Bluesky Open v0.3.1** — 31 operations in 4 resources, plus 3 embed
options inside Create a Post (34 features locked Nov 7, 2026).

## Why this node exists

The community node previously used for this project
(`n8n-nodes-bluesky-full` v0.1.13) stored hidden `accessJwt` /
`refreshJwt` tokens in its credential and tried to reuse / refresh them
in `preAuthentication`. Fresh credentials worked manually for a few
hours, then scheduled and manual runs failed with the same generic
`Bad request - please check your parameters`, while a login test still
passed and the account could still post in the Bluesky app. The node
also swallowed Bluesky's error body, so the real reason was never
visible.

This node avoids that whole class of bug:

- **Fresh `createSession` on every execution.** No cached tokens, no
  `preAuthentication` token persistence, nothing to go stale. The
  access token is used only inside that execution and then discarded.
  At ~4 posts/day this is well within Bluesky's documented
  `createSession` limits (30 per 5 minutes, 300 per day per account).
  The node logs in once per `execute()` call and reuses that token for
  all items in that call; a 401 on any authenticated call is retried
  once with a fresh session.
- **Real PDS resolution.** The node logs in via the credential PDS
  URL (default `https://bsky.social`, the entryway for Bluesky-hosted
  accounts), then reads the session's `didDoc` and uses the real PDS
  (`service` entry ending `#atproto_pds`, type
  `AtprotoPersonalDataServer`) for authenticated calls. If there is no
  valid PDS endpoint in the DID document, it falls back to the
  credential URL. No PDS host is hard-coded.
- **Full errors, never "Bad request".** Any Bluesky failure surfaces
  the HTTP status plus the XRPC `{error, message}` body, for example
  `Bluesky createRecord failed (400): InvalidRequest — …`. Tokens and
  passwords are never included in errors, output, or logs.
- **Correct facets.** Facet byte offsets are UTF-8 bytes of the text
  prefix (via `TextEncoder`), never JS string length. URLs are
  detected first (trailing punctuation stripped), mentions/tags inside
  a URL are discarded, facets are sorted by `byteStart` and never
  overlap. Mentions are resolved to DIDs via the unauthenticated
  `resolveHandle` endpoint; a mention that cannot be resolved is
  dropped (text kept) and reported in `facetNotes`.
- **Hard limits, no silent truncation.** Text must be ≤ 300 graphemes
  (`Intl.Segmenter`) **and** ≤ 3000 UTF-8 bytes, otherwise the node
  fails with the counts in the message. `langs` maximum 3, `tags`
  maximum 8 (each ≤ 64 graphemes).

## Setup

1. In Bluesky, create an **app password**: Settings → Privacy and
   security → App passwords. Never use the main account password.
2. In n8n, create a credential of type **Bluesky Open API**:
   - PDS Server URL: `https://bsky.social` (or your real PDS host for a
     self-hosted account)
   - Identifier: your handle, e.g. `example.bsky.social`
   - App Password: the app password from step 1 (masked, encrypted by
     n8n; never paste it into a workflow, a test, or chat)
3. Test the credential in n8n. The test is a real `createSession`
   call, so it does validate the identifier and password. It counts
   as one login against the limits above.

Use a **separate credential per account**. For testing, create a test
Bluesky account and a second "Bluesky Open API" credential for it —
never test new operations on a production account.

## Resources and operations (v0.3.1)

Operations are grouped by resource, so no list is ever longer than 12.

**Post (12)**
- Create a Post — text, facets, langs, tags, plus embeds (below)
- Delete a Post — post AT-URI; only the credential account's own posts
- Get a Post — 1–25 post AT-URIs (`app.bsky.feed.getPosts`)
- Get the Likes of a Post / Get the Reposts of a Post / Get Quotes of a Post
- Get a Post Thread — depth and parent height, each 0–10
- Like a Post / Repost a Post — post URI, CID fetched first if not given
- Search Posts — query, sort (top/latest), author, tag, language
- Unlike a Post / Unrepost a Post — the post itself (AT-URI, bsky.app
  URL, or post ID), or the like/repost record URI returned by
  Like/Repost; giving the post finds and deletes every matching record

**Feed (4)**
- Get the Home Timeline
- Get the Feed of an Account — user, filter (posts, no replies by default);
  leave the user empty for your own account
- Get a Custom Feed — feed generator AT-URI, or a bsky.app feed URL
- Get the Actor Likes — the credential account's own likes only
  (Bluesky's rule: actor must be the requesting account, so there
  is no User input — the node uses the session DID)

**Notification (3)**
- Get Many Notifications — default reasons are mentions and replies
  only; likes, reposts and follows appear only in `reasonCounts`;
  quotes are out unless explicitly included. Returns
  `{ notifications, reasonCounts, cursor, seenAt }`. Fetching never
  marks anything as read.
- Get the Unread Notification Count
- Mark Notifications as Read — explicit only, `seenAt` (defaults to now)

**User (12)**
- Block a User / Follow a User — handle or DID, resolved to a DID
- Unblock a User / Unfollow a User — the user (handle or DID), or the
  block/follow **record URI** returned by Block/Follow; giving the
  user finds and deletes their record
- Get a User / Get Profiles (1–25 users) / Get Relationships
  (first user is the account, the rest are the other accounts).
  Get a User, Get Followers and Get Follows take an empty user to
  mean your own account.
- Get Followers / Get Follows
- Mute a User / Unmute a User — `muteActor` / `unmuteActor` procedures,
  with optional reposts-only / quote-posts-only scope on Mute
- Search Users

List operations return the API response as a single item
(`{ feed, cursor }`, `{ posts, cursor }`, `{ subjects, cursor }`, …)
so pagination uses `$json.cursor`. Get a Post / Get a User return the
single object / response as-is. Create / Like / Repost / Follow / Block
return the `createRecord` response (`uri`, `cid`, …). Delete returns
`{ deleted: true, uri, collection }`. Unlike / Unrepost / Unblock /
Unfollow return `{ deleted: true, uris, deletedCount, collection }`
— `uri` as well when exactly one record was deleted, and `postUri`
(Unlike / Unrepost by post) or `actor` (Unblock / Unfollow by user)
when the record was found from the post or the user.
Mute / Unmute return `{ actor, muted }`. Mark as Read returns
`{ seenAt, markedAsRead: true }`.

## Post references (v0.3.1)

Every post-URI input — Delete a Post, Get a Post, Get the Likes /
Reposts / Quotes of a Post, Get a Post Thread, Like a Post, Repost a
Post, Unlike / Unrepost a Post, and the Quoted Post field on Create —
accepts any of these three forms:

1. **Full AT-URI:** `at://did:plc:…/app.bsky.feed.post/<post-id>`, or
   `at://<handle>/app.bsky.feed.post/<post-id>` (the handle is resolved
   to a DID for you).
2. **Bluesky web URL:** `https://bsky.app/profile/<handle-or-did>/post/<post-id>`
   (http also works; a trailing slash, query string or fragment is stripped).
3. **Just the post ID** (rkey), e.g. `3mzsq5l3afl2d` — the node builds the
   AT-URI from the credential account's DID, so a bare ID always means
   the credential account's own post.

Unlike / Unrepost also take a **post** reference — any of the three
forms above. When you give a post, the node looks up your like /
repost record(s) for it (see below) and deletes every match, so
unliking a post you liked twice removes both records. A bare ID is
read as a record ID first, then as a post ID. The record form still
works as before: a full AT-URI of the like / repost record, or just
its record ID.

## Simpler references (v0.3.0 usability amendment)

Nothing in the node should make you handle a record URI by hand if
there is a plainer thing to name instead:

- **Unlike / Unrepost by post:** give the post (AT-URI, bsky.app
  URL, or post ID). The node lists your own like / repost records
  (`com.atproto.repo.listRecords` on your own PDS, newest first, up
  to 1,000 records) and deletes every record whose subject is that
  post. If you have not liked / reposted it, it fails with a clear
  error — "You have not liked the post …" — and deletes nothing.
- **Unfollow / Unblock by user:** give the user (handle or DID). The
  node lists your own follow / block records the same way and deletes
  the one for that user. If there is none, it fails clearly — "You do
  not follow …" / "You have not blocked …" — and deletes nothing.
- **Get a Custom Feed by URL:** the Feed URI field also takes a
  bsky.app feed URL, `https://bsky.app/profile/<handle>/feed/<feed-id>`,
  with the same stripping rules as post URLs. A bare feed ID is not
  accepted — on its own it does not say whose feed it is.
- **Blank user means you:** Get the Feed of an Account, Get Followers,
  Get Follows and Get a User all take an empty User field to mean the
  credential account (the node uses the DID from the fresh session,
  the same way Get the Actor Likes already does).
- **Plain-language labels:** fields are called **User** / **Users**
  instead of Actor / Actors (the Bluesky API still calls them actors,
  so the internal parameter names are unchanged), and the operations
  are **Get Followers** and **Get Follows** instead of "Get the
  followers of a user" / "Get the accounts a user follows".

The lookup only ever reads your own repo, so it can only ever delete
your own records — the safety rule is unchanged, it just no longer
needs you to supply the record URI. The record-URI forms still work
everywhere they did before, so existing workflows keep running.

The normal workflow pattern is not to type any of these by hand:
**Create → Delete** (pass the `uri` from Create's output into Delete),
or **Get the Feed of an Account → Delete** (pick a post from the feed
and pass its `uri` into Delete). The URI flows from a previous node;
the three forms above are for the times you do have to type or paste
something, e.g. pasting a post link copied from the Bluesky app.

Safety is unchanged: Delete / Unlike / Unrepost only delete records
belonging to the credential account. If the reference names another
account's record, the node fails with a clear error instead of
deleting anything. A bare post ID can therefore never delete someone
else's post — it can only ever name your own.

## Create embeds (inside Create a Post, not separate operations)

- **Images** — 1–4 images, each from a binary property on the input
  item (from a previous node, e.g. HTTP Request or Read Binary File),
  each with alt text (required; an empty string is allowed). Each
  image is uploaded with `com.atproto.repo.uploadBlob` first (max
  2,000,000 bytes each) and embedded as `app.bsky.embed.images`.
  Blob upload uses native `fetch` with the fresh-session token, because
  n8n's JSON-oriented `httpRequest` helper is not verified for raw
  binary bodies — verify this path on a test account before trusting it
  in production.
- **Link Card** — URI, title and description (all required by the
  lexicon), optional thumbnail binary property (max 1,000,000 bytes),
  embedded as `app.bsky.embed.external`.
- **Quote Post** — quoted post URI and CID (CID fetched first if not
  given), embedded as `app.bsky.embed.record`. With images or a link
  card as well, it becomes `app.bsky.embed.recordWithMedia`.

## What is NOT in v0.3.1

- **Reply.** Deliberately out of scope (Gareth, Nov 7). No Reply
  action, no reply field on Create. A design is banked separately;
  it stays gated until he gives a build go-ahead.
- **Video** (`app.bsky.embed.video` / `app.bsky.video.*`), **bookmarks,
  drafts, starter packs, lists, suggestions/trends, DMs** (`chat.bsky.*`),
  **push, age assurance, contacts**. None of these are in v0.3.1.
- **Deduplication, seen-marking, and approval gating live in the
  workflow, not in the node.** The node returns notifications plus a
  cursor; the workflow stores the last processed `indexedAt`/cursor.
  Fetching notifications never calls `updateSeen`.

## Install

Published on npm as `n8n-nodes-bluesky-open`. Install it by name — never
from a local path or tarball in production — and test on a test account
first (see Setup above: create a test Bluesky account and a second
"Bluesky Open API" credential for it).

Option A — n8n UI (self-hosted, Owner/Admin only):

1. Settings → Community Nodes → Install
2. Enter the package name: `n8n-nodes-bluesky-open`
3. Tick the "unverified code" risk checkbox and install
4. Restart n8n if prompted; the node appears as **Bluesky Open**

Option B — Docker / CLI (required for queue mode, where the UI
installer is unavailable):

```bash
# Inside the n8n container's install directory, or baked into the image:
npm install n8n-nodes-bluesky-open
# then restart n8n. For Docker, bake the install into the image
# (RUN npm install …) so it survives container recreation;
# a plain docker restart does not reinstall a package that lived
# only in an ephemeral layer.
```

Verified nodes only: this package is published from GitHub Actions with
an npm provenance attestation, and is submitted for verification through
the n8n Creator Portal. Until it is verified, n8n Cloud users cannot
install it from the nodes panel — self-hosted users install by name as
above.

## Test workflow

Build a minimal workflow to try it out:

Manual Trigger → Set (text) → Bluesky Open (Post: Create a Post) → (output)

Create the Bluesky Open API credential, set the Set node text to a
clearly-marked test post, run it manually, and delete the test post
from Bluesky if it succeeds. Do not connect it to a Schedule Trigger
until a manual test posts cleanly and the output `uri` matches a live
post.

## Build

```bash
npm install
npm run build   # n8n-node build: tsc + icon copy
npm test        # node --test test/ (pure-function tests, no network, no credentials)
npm run lint    # n8n-node lint
```

## Token lifetimes — not hard-coded

Sources disagree on access-token lifetime (reports range from minutes
to ~2 hours). This node does not hard-code any lifetime: it logs in
fresh on every execution, and on a 401 it logs in fresh again and
retries once. If a future version adds token caching, it must decode
the JWT `exp` claim and prove, on the target n8n version, that a
rotated refresh token is persisted back into the credential — the
failure mode this node was built to avoid.

## Sources

Research spec: `~/workspace/research_notes/bluesky-atproto-node-research-20261103-1325/report.md`
and the built spec page (artifact slug `at-protocol-research`).
API map: `~/workspace/fungi-explained/bluesky-open-design/API-MAP.md`
(canonical lexicons: bluesky-social/bsky, `lexicons/app/bsky`, checked
2026-11-07; 160 lexicon files).
Official docs: https://bsky.network/docs/rate-limits/ ,
https://bsky.network/docs/bluesky-api/creating-a-post/ ,
https://atproto.com/specs/did , https://docs.n8n.io/connect/create-nodes/
