/**
 * Pure helpers for Bluesky Open operations beyond Post Create.
 *
 * No n8n dependencies here, so these functions are unit-testable in
 * plain Node (see test/bluesky.test.mjs). Lexicon details were checked
 * 2026-11-07 against the canonical bluesky-social/bsky lexicons
 * (lexicons/app/bsky) — see bluesky-open-design/API-MAP.md.
 *
 * Record-creating actions (Like, Repost, Follow, Block) are
 * com.atproto.repo.createRecord calls on the account's own PDS, with
 * the record $type and collection below. Unlike / Unrepost / Unfollow /
 * Unblock are com.atproto.repo.deleteRecord calls. The caller may
 * supply the record URI directly, or the thing the record refers to —
 * the post for Unlike / Unrepost, the user for Unfollow / Unblock —
 * and the node finds the caller's own record for it with
 * com.atproto.repo.listRecords (matching value.subject.uri for
 * like/repost records, value.subject for follow/block records). The
 * lookup only ever reads the credential account's own repo, so it can
 * only ever delete the caller's own records — nothing is guessed
 * from another account.
 *
 * Mute / Unmute are procedures (app.bsky.graph.muteActor /
 * unmuteActor), not records. updateSeen is a procedure
 * (app.bsky.notification.updateSeen) and is ONLY called by the
 * explicit "Mark notifications as read" operation, never on fetch.
 */

export interface StrongRef {
	uri: string;
	cid: string;
}

export interface AtUriParts {
	did: string;
	collection: string;
	rkey: string;
}

/** Parse an at:// URI into its parts, or return null if it is not one. */
export function parseAtUri(uri: string): AtUriParts | null {
	const m = /^at:\/\/([^/]+)\/([^/]+)\/([^/?#]+)$/.exec(uri.trim());
	if (!m) return null;
	return { did: m[1], collection: m[2], rkey: m[3] };
}

/**
 * A record key (rkey) as used in AT-URIs. Post rkeys are normally
 * TIDs (13 lowercase base32 characters), but custom rkeys exist, so
 * this accepts 1–64 characters of letters, digits, dot, underscore,
 * hyphen and tilde, starting with a letter or digit. Anything else
 * (spaces, slashes, `!`, …) is not a valid rkey.
 */
export function isValidRkey(rkey: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/.test(rkey);
}

/** Build a full AT-URI from a repo DID and an rkey. */
export function buildPostUri(did: string, rkey: string): string {
	return `at://${did}/app.bsky.feed.post/${rkey}`;
}

function buildRecordUri(did: string, collection: string, rkey: string): string {
	return `at://${did}/${collection}/${rkey}`;
}

async function resolveRepo(
	repo: string,
	resolveHandle: (handle: string) => Promise<string | null>,
): Promise<string> {
	if (isDid(repo)) return repo;
	const did = await resolveHandle(repo);
	if (!did) throw new Error(`Bluesky could not resolve handle "${repo}" to a DID.`);
	return did;
}

/**
 * Resolve a list of actor identifiers (handles or DIDs) to DIDs.
 *
 * app.bsky.graph.getRelationships requires DIDs for `others`, so
 * handles must be resolved first — the same way Follow/Block
 * resolve their User input. DIDs pass through unchanged. Throws
 * when a handle cannot be resolved or an entry is empty.
 */
export async function resolveActorList(
	actors: string[],
	resolveHandle: (handle: string) => Promise<string | null>,
): Promise<string[]> {
	const dids: string[] = [];
	for (const actor of actors) {
		const value = (actor ?? '').trim();
		if (!value) throw new Error('An actor (handle or DID) is required.');
		dids.push(await resolveRepo(value, resolveHandle));
	}
	return dids;
}

/**
 * Parse a reference to a record into a full AT-URI.
 *
 * Accepted forms (v0.3.0 — Gareth, Nov 8, so the end user never has
 * to know an AT-URI by heart):
 * 1. Full AT-URI: at://did:plc:…/<collection>/<rkey>, or
 *    at://<handle>/<collection>/<rkey> (the handle is resolved).
 * 2. Bluesky web URL, post collection only:
 *    https://bsky.app/profile/<handle-or-did>/post/<rkey>
 *    (http also accepted; trailing slash, query string and fragment
 *    are stripped). Any other host is rejected.
 * 3. Just the record ID (rkey) alone, e.g. 3mzsq5l3afl2d — built
 *    into an AT-URI using the credential account's DID. A bare rkey
 *    therefore always means the credential account's own record;
 *    it is never guessed from a different account.
 *
 * Throws a clear Error for: empty input, an unrecognised format, a
 * bad rkey, a non-bsky.app URL host, a malformed bsky.app URL, an
 * AT-URI for the wrong collection, or a handle that cannot be
 * resolved. It never silently guesses a repo DID.
 */
export async function parseRecordReference(
	input: string,
	ownDid: string,
	collection: string,
	resolveHandle: (handle: string) => Promise<string | null>,
): Promise<string> {
	const value = (input ?? '').trim();
	if (!value) {
		throw new Error(
			`A ${collection} record reference is required. Use a full AT-URI (at://did:plc:…/${collection}/<record-id>), a bsky.app post URL, or just the record ID.`,
		);
	}
	if (/^https?:\/\//i.test(value)) {
		if (collection !== 'app.bsky.feed.post') {
			throw new Error(
				`A bsky.app post URL does not identify a ${collection} record. Use its full AT-URI or just its record ID.`,
			);
		}
		let url: URL | null = null;
		try {
			url = new URL(value);
		} catch {
			url = null;
		}
		if (!url) {
			throw new Error(`"${value}" is not a valid URL. Use a bsky.app post URL, a full AT-URI, or just the post ID.`);
		}
		const host = url.hostname.toLowerCase();
		if (host !== 'bsky.app' && host !== 'www.bsky.app') {
			throw new Error(`Only bsky.app post URLs are accepted, got host "${host}".`);
		}
		const parts = url.pathname.split('/').filter(Boolean);
		if (parts.length !== 4 || parts[0] !== 'profile' || parts[2] !== 'post') {
			throw new Error(
				`A bsky.app post URL looks like https://bsky.app/profile/<handle-or-did>/post/<post-id>, got "${value}".`,
			);
		}
		const rkey = parts[3];
		if (!isValidRkey(rkey)) {
			throw new Error(`"${rkey}" is not a valid post ID (rkey) in "${value}".`);
		}
		const did = await resolveRepo(parts[1], resolveHandle);
		return buildPostUri(did, rkey);
	}
	if (value.startsWith('at://')) {
		const parts = parseAtUri(value);
		if (!parts) {
			throw new Error(
				`"${value}" is not a valid at:// URI. Expected at://<handle-or-did>/${collection}/<record-id>.`,
			);
		}
		if (parts.collection !== collection) {
			throw new Error(`"${value}" is a ${parts.collection} record, not a ${collection} record.`);
		}
		if (!isValidRkey(parts.rkey)) {
			throw new Error(`"${parts.rkey}" is not a valid record ID (rkey) in "${value}".`);
		}
		const did = await resolveRepo(parts.did, resolveHandle);
		return buildRecordUri(did, collection, parts.rkey);
	}
	if (!isValidRkey(value)) {
		throw new Error(
			`"${value}" is not a valid post ID (rkey). Use a full AT-URI, a bsky.app post URL, or just the post ID (e.g. 3mzsq5l3afl2d).`,
		);
	}
	if (!ownDid || !isDid(ownDid)) {
		throw new Error('A bare post ID needs the credential account DID, which was not available.');
	}
	return buildRecordUri(ownDid, collection, value);
}

/** Parse a reference to a post into a full AT-URI (see parseRecordReference). */
export async function parsePostReference(
	input: string,
	ownDid: string,
	resolveHandle: (handle: string) => Promise<string | null>,
): Promise<string> {
	return parseRecordReference(input, ownDid, 'app.bsky.feed.post', resolveHandle);
}

/**
 * Parse a reference to a custom feed generator into a full AT-URI.
 *
 * Accepted forms (v0.3.0 usability amendment — Gareth, Nov 8):
 * 1. Full AT-URI: at://did:plc:…/app.bsky.feed.generator/<rkey>, or
 *    at://<handle>/app.bsky.feed.generator/<rkey> (the handle is
 *    resolved).
 * 2. Bluesky web URL: https://bsky.app/profile/<handle-or-did>/feed/<rkey>
 *    (http also accepted; trailing slash, query string and fragment
 *    are stripped). Any other host is rejected.
 *
 * A bare rkey is NOT accepted here — a feed ID on its own does not
 * say whose feed it is. Throws a clear Error for: empty input, an
 * unrecognised format, a bad rkey, a non-bsky.app URL host, a
 * malformed bsky.app URL, an AT-URI for the wrong collection, or a
 * handle that cannot be resolved.
 */
export async function parseFeedReference(
	input: string,
	resolveHandle: (handle: string) => Promise<string | null>,
): Promise<string> {
	const value = (input ?? '').trim();
	if (!value) {
		throw new Error(
			'A feed reference is required. Use a full AT-URI (at://did:plc:…/app.bsky.feed.generator/<feed-id>) or a bsky.app feed URL (https://bsky.app/profile/<handle>/feed/<feed-id>).',
		);
	}
	if (/^https?:\/\//i.test(value)) {
		let url: URL | null = null;
		try {
			url = new URL(value);
		} catch {
			url = null;
		}
		if (!url) {
			throw new Error(`"${value}" is not a valid URL. Use a bsky.app feed URL or a full AT-URI.`);
		}
		const host = url.hostname.toLowerCase();
		if (host !== 'bsky.app' && host !== 'www.bsky.app') {
			throw new Error(`Only bsky.app feed URLs are accepted, got host "${host}".`);
		}
		const parts = url.pathname.split('/').filter(Boolean);
		if (parts.length !== 4 || parts[0] !== 'profile' || parts[2] !== 'feed') {
			throw new Error(
				`A bsky.app feed URL looks like https://bsky.app/profile/<handle-or-did>/feed/<feed-id>, got "${value}".`,
			);
		}
		const rkey = parts[3];
		if (!isValidRkey(rkey)) {
			throw new Error(`"${rkey}" is not a valid feed ID (rkey) in "${value}".`);
		}
		const did = await resolveRepo(parts[1], resolveHandle);
		return `at://${did}/app.bsky.feed.generator/${rkey}`;
	}
	if (value.startsWith('at://')) {
		const parts = parseAtUri(value);
		if (!parts) {
			throw new Error(
				`"${value}" is not a valid at:// URI. Expected at://<handle-or-did>/app.bsky.feed.generator/<feed-id>.`,
			);
		}
		if (parts.collection !== 'app.bsky.feed.generator') {
			throw new Error(`"${value}" is a ${parts.collection} record, not a app.bsky.feed.generator record.`);
		}
		if (!isValidRkey(parts.rkey)) {
			throw new Error(`"${parts.rkey}" is not a valid feed ID (rkey) in "${value}".`);
		}
		const did = await resolveRepo(parts.did, resolveHandle);
		return `at://${did}/app.bsky.feed.generator/${parts.rkey}`;
	}
	throw new Error(
		`"${value}" is not a feed reference. Use a full AT-URI or a bsky.app feed URL (https://bsky.app/profile/<handle>/feed/<feed-id>).`,
	);
}

/** A record as returned by com.atproto.repo.listRecords. */
export interface ListedRecord {
	uri?: unknown;
	cid?: unknown;
	value?: unknown;
}

/**
 * The subject of a listed like/repost record: value.subject.uri is the
 * liked/reposted post's AT-URI. Returns '' when the shape is wrong.
 */
export function subjectUriOfRecord(value: unknown): string {
	if (!value || typeof value !== 'object') return '';
	const subject = (value as Record<string, unknown>).subject;
	if (!subject || typeof subject !== 'object') return '';
	const uri = (subject as Record<string, unknown>).uri;
	return typeof uri === 'string' ? uri : '';
}

/**
 * The subject of a listed follow/block record: value.subject is the
 * followed/blocked account's DID. Returns '' when the shape is wrong.
 */
export function subjectDidOfRecord(value: unknown): string {
	if (!value || typeof value !== 'object') return '';
	const subject = (value as Record<string, unknown>).subject;
	return typeof subject === 'string' ? subject : '';
}

/**
 * URIs of the listed like/repost records whose subject is the given
 * post URI. Every match is returned — if a post was liked twice, both
 * records come back, so Unlike deletes all of them.
 */
export function findRecordsForPost(records: ListedRecord[], postUri: string): string[] {
	const found: string[] = [];
	for (const record of records) {
		if (typeof record.uri === 'string' && subjectUriOfRecord(record.value) === postUri) {
			found.push(record.uri);
		}
	}
	return found;
}

/**
 * URIs of the listed follow/block records for the given subject DID.
 * Normally at most one; every match is returned so Unfollow / Unblock
 * never leaves a stray record behind.
 */
export function findRecordsForSubject(records: ListedRecord[], subjectDid: string): string[] {
	const found: string[] = [];
	for (const record of records) {
		if (typeof record.uri === 'string' && subjectDidOfRecord(record.value) === subjectDid) {
			found.push(record.uri);
		}
	}
	return found;
}

export function isDid(value: string): boolean {
	return value.trim().startsWith('did:');
}

/** Split a comma-separated parameter into trimmed, non-empty values. */
export function parseCommaList(input: string): string[] {
	return input
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}

/** Clamp a list limit to the 1..100 range Bluesky list endpoints use. */
export function clampLimit(value: number, fallback = 25): number {
	if (!Number.isFinite(value)) return fallback;
	return Math.min(100, Math.max(1, Math.floor(value)));
}

export function recordCreatedAt(createdAt?: string): string {
	return createdAt ?? new Date().toISOString();
}

export function buildLikeRecord(subject: StrongRef, createdAt?: string) {
	return {
		$type: 'app.bsky.feed.like',
		subject: { uri: subject.uri, cid: subject.cid },
		createdAt: recordCreatedAt(createdAt),
	};
}

export function buildRepostRecord(subject: StrongRef, createdAt?: string) {
	return {
		$type: 'app.bsky.feed.repost',
		subject: { uri: subject.uri, cid: subject.cid },
		createdAt: recordCreatedAt(createdAt),
	};
}

export function buildFollowRecord(subjectDid: string, createdAt?: string) {
	return {
		$type: 'app.bsky.graph.follow',
		subject: subjectDid,
		createdAt: recordCreatedAt(createdAt),
	};
}

export function buildBlockRecord(subjectDid: string, createdAt?: string) {
	return {
		$type: 'app.bsky.graph.block',
		subject: subjectDid,
		createdAt: recordCreatedAt(createdAt),
	};
}

export interface ImageEmbedItem {
	blob: unknown;
	alt: string;
	aspectRatio?: { width: number; height: number };
}

export function buildImageEmbed(images: ImageEmbedItem[]) {
	if (images.length < 1 || images.length > 4) {
		throw new Error(`Bluesky images embed needs 1–4 images, got ${images.length}.`);
	}
	for (const image of images) {
		if (typeof image.alt !== 'string') {
			throw new Error('Bluesky image alt text is required (an empty string is allowed).');
		}
	}
	return {
		$type: 'app.bsky.embed.images',
		images: images.map((image) => ({
			image: image.blob,
			alt: image.alt,
			...(image.aspectRatio ? { aspectRatio: image.aspectRatio } : {}),
		})),
	};
}

export interface ExternalEmbedInput {
	uri: string;
	title: string;
	description: string;
	thumb?: unknown;
}

export function buildExternalEmbed(input: ExternalEmbedInput) {
	if (!input.uri || !input.title || !input.description) {
		throw new Error('Bluesky link card needs a URI, a title and a description.');
	}
	return {
		$type: 'app.bsky.embed.external',
		external: {
			uri: input.uri,
			title: input.title,
			description: input.description,
			...(input.thumb !== undefined ? { thumb: input.thumb } : {}),
		},
	};
}

export function buildRecordEmbed(record: StrongRef) {
	return {
		$type: 'app.bsky.embed.record',
		record: { uri: record.uri, cid: record.cid },
	};
}

export function buildRecordWithMedia(record: StrongRef, media: unknown) {
	return {
		$type: 'app.bsky.embed.recordWithMedia',
		record: buildRecordEmbed(record),
		media,
	};
}

/** A raw notification item as returned by listNotifications. */
export interface RawNotification {
	uri?: unknown;
	cid?: unknown;
	author?: { did?: unknown; handle?: unknown };
	reason?: unknown;
	reasonSubject?: unknown;
	record?: { subject?: { uri?: unknown; cid?: unknown }; text?: unknown };
	isRead?: unknown;
	indexedAt?: unknown;
	[key: string]: unknown;
}

export interface NotificationSummary {
	uri: string;
	reason: string;
	authorHandle: string;
	authorDid: string;
	text: string;
	postUri: string;
	postCid: string;
	indexedAt: string;
	isRead: boolean;
}

/** Reduce a raw notification to the short fields a workflow needs. */
export function summariseNotification(item: RawNotification): NotificationSummary {
	const author = item.author ?? {};
	const subject = item.record?.subject ?? {};
	const postUri =
		typeof item.reasonSubject === 'string'
			? item.reasonSubject
			: typeof subject.uri === 'string'
				? subject.uri
				: typeof item.uri === 'string'
					? item.uri
					: '';
	const postCid =
		typeof subject.cid === 'string'
			? subject.cid
			: typeof item.cid === 'string'
				? item.cid
				: '';
	return {
		uri: typeof item.uri === 'string' ? item.uri : '',
		reason: typeof item.reason === 'string' ? item.reason : '',
		authorHandle: typeof author.handle === 'string' ? author.handle : '',
		authorDid: typeof author.did === 'string' ? author.did : '',
		text: typeof item.record?.text === 'string' ? (item.record.text as string) : '',
		postUri,
		postCid,
		indexedAt: typeof item.indexedAt === 'string' ? item.indexedAt : '',
		isRead: item.isRead === true,
	};
}

/**
 * Filter notifications to the given reasons, counting every reason in
 * the fetched page first. Default callers pass ['mention', 'reply']:
 * likes / reposts / follows appear only in `counts`, quotes are out
 * unless the caller explicitly includes 'quote'.
 */
export function filterNotifications(
	items: RawNotification[],
	reasons: string[],
): { filtered: NotificationSummary[]; counts: Record<string, number> } {
	const counts: Record<string, number> = {};
	for (const item of items) {
		const reason = typeof item.reason === 'string' ? item.reason : 'unknown';
		counts[reason] = (counts[reason] ?? 0) + 1;
	}
	const wanted = new Set(reasons);
	return {
		filtered: items
			.filter((item) => typeof item.reason === 'string' && wanted.has(item.reason))
			.map((item) => summariseNotification(item)),
		counts,
	};
}
