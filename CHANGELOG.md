# Changelog

All notable changes to this project will be documented in this file.

## [0.3.4] - 2026-12-08

### Fixed

- Operation display names no longer repeat the resource, per n8n's
  community-node guidelines (`@n8n/scan-community-package` reported 34
  warnings): "Create a Post" is now "Create", "Block a User" is now
  "Block", and so on for all 17 affected operations. Operation values
  are unchanged, so existing workflows are unaffected. README and
  field descriptions updated to match.

## [0.3.3] - 2026-12-08

### Fixed

- `npm test` now builds first. The tests import the compiled output in
  `dist/`, which does not exist in a fresh checkout, so the publish
  workflow's Test step failed before any test ran. Building first fixes
  the workflow and also fixes `npm test` for anyone cloning the repo.

## [0.3.2] - 2026-12-08

### Changed

- No code changes. Patch release to validate the npm trusted publisher
  (GitHub Actions OIDC) configuration before its first-use deadline.

## [0.3.1] - 2026-12-08

### Fixed

- Get Relationships now resolves handles to DIDs, matching Follow, Block,
  Unfollow and Unblock. Previously the `others` entries in Get Relationships
  had to be DIDs; the node now resolves every entry in the Users list through
  the existing `resolveRepo` mechanism (new pure helper `resolveActorList` in
  `nodes/Bluesky/bluesky.ts`), so handles, DIDs, or a mix all work. No other
  operation changed. The Users field description no longer says "(DIDs)" —
  it now reads "first entry is the account, the rest are the other accounts".

## [0.3.0] - 2026-11-08

### Changed

- Post references simplified: every post-URI input (Delete a Post, Get a
  Post, Get the Likes / Reposts / Quotes of a Post, Get a Post Thread, Like
  a Post, Repost a Post, Unlike / Unrepost a Post, and the Quoted Post field
  on Create) now accepts a full AT URI, a bsky.app post URL, or a bare post
  ID (rkey — always meaning the credential account's own post).
- Unlike / Unrepost by post: give the post instead of the like / repost
  record URI. The node finds and deletes every matching record in your own
  repo (via `com.atproto.repo.listRecords`, newest first, up to 1,000
  records); if you have not liked / reposted it, it fails clearly and
  deletes nothing.
- Unfollow / Unblock by user: give the handle or DID instead of the
  follow / block record URI. The node finds and deletes the matching record
  in your own repo.
- Get a Custom Feed accepts a bsky.app feed URL as well as an AT URI.
- Blank User means the credential account for Get the Feed of an Account,
  Get Followers, Get Follows, and Get a User.
- Labels: field `Actor` → `User`, `Actors` → `Users`; operations renamed
  Get Followers and Get Follows.
- Get Actor Likes: no Actor field. The node always returns the credential
  account's own likes (Bluesky returns only the requesting account's likes).
- Repeated query parameters are serialized as repeated keys, fixing Get
  Profiles, Get a Post with multiple URIs, and Get Relationships.

## [0.2.0] - 2026-11-08

### Added

- Renamed from `n8n-nodes-bluesky-fresh-session` (Bluesky Fresh Post,
  Post Create only) to `n8n-nodes-bluesky-open` (Bluesky Open).
  Expanded from a single Create operation to 31 operations across Post
  (12), Feed (4), Notifications (3) and User (12), plus 3 embed options
  inside Create a Post (Images, Link Card, Quote) — 34 features.
- Shared rules from the start: fresh `createSession` on every execution
  (no cached tokens), real PDS resolution from the session DID document,
  full Bluesky errors (HTTP status plus the XRPC `{error, message}` body),
  401 retried once with a fresh session, facet byte offsets in UTF-8 bytes,
  and hard 300-grapheme / 3000-byte limits on Create with no silent
  truncation.
- Reply is deliberately out of scope.
