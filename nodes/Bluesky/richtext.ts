/**
 * Pure rich-text helpers for Bluesky posts.
 *
 * No n8n dependencies here, so these functions are unit-testable in plain Node.
 * Rules follow ~/workspace/research_notes/bluesky-atproto-node-research-20261103-1325/report.md
 * sections 3.3 and 4:
 *  - 300 graphemes (Intl.Segmenter) AND 3000 UTF-8 bytes, both enforced.
 *  - Facet byte offsets are UTF-8 bytes of the text prefix (TextEncoder),
 *    never JS string length (UTF-16 units) or code-point count.
 *  - URLs are detected first; mentions/tags inside a URL are discarded.
 *  - Facets are sorted by byteStart, never overlap, never split a UTF-8
 *    or grapheme boundary (ranges come from regex matches on the text).
 */

export interface FacetFeature {
	$type: string;
	[key: string]: unknown;
}

export interface Facet {
	index: { byteStart: number; byteEnd: number };
	features: FacetFeature[];
}

export interface DetectedFacet extends Facet {
	kind: 'link' | 'mention' | 'tag';
	jsStart: number;
	jsEnd: number;
	raw: string;
}

const encoder = new TextEncoder();

export function countGraphemes(text: string): number {
	return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)].length;
}

export function utf8ByteLength(text: string): number {
	return encoder.encode(text).length;
}

/** UTF-8 byte offset of a JS (UTF-16) index into `text`. */
export function byteOffset(text: string, jsIndex: number): number {
	return encoder.encode(text.slice(0, jsIndex)).length;
}

export function validateText(text: string): void {
	if (!text || !text.trim()) {
		throw new Error('Bluesky post text is empty. v1 is text-only, so text is required.');
	}
	const graphemes = countGraphemes(text);
	const bytes = utf8ByteLength(text);
	if (graphemes > 300) {
		throw new Error(
			`Bluesky post is ${graphemes} graphemes, over the 300-grapheme limit (${bytes} UTF-8 bytes). Shorten the text; this node never silently truncates.`,
		);
	}
	if (bytes > 3000) {
		throw new Error(
			`Bluesky post is ${bytes} UTF-8 bytes, over the 3000-byte limit (${graphemes} graphemes). Shorten the text; this node never silently truncates.`,
		);
	}
}

export function parseLangs(input: string): string[] {
	const langs = input
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	if (langs.length > 3) {
		throw new Error(`Bluesky langs has ${langs.length} entries, over the maximum of 3.`);
	}
	for (const lang of langs) {
		if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]+)?$/.test(lang)) {
			throw new Error(`Bluesky lang "${lang}" is not a BCP-47 language tag (for example "en" or "en-US").`);
		}
	}
	return langs;
}

export function parseTags(input: string): string[] {
	const tags = input
		.split(',')
		.map((s) => s.trim().replace(/^#/, ''))
		.filter(Boolean);
	if (tags.length > 8) {
		throw new Error(`Bluesky tags has ${tags.length} entries, over the maximum of 8.`);
	}
	for (const tag of tags) {
		if (countGraphemes(tag) > 64) {
			throw new Error(`Bluesky tag "${tag}" is over the 64-grapheme limit.`);
		}
	}
	return tags;
}

const TRAILING_URL_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

function stripTrailingUrlPunctuation(url: string): string {
	return url.replace(TRAILING_URL_PUNCTUATION, '');
}

function isInsideRange(jsStart: number, ranges: Array<{ jsStart: number; jsEnd: number }>): boolean {
	return ranges.some((r) => jsStart >= r.jsStart && jsStart < r.jsEnd);
}

/**
 * Detect facets, without resolving mentions. The caller resolves mentions
 * to DIDs and then calls buildFacets() with the resolved map.
 * Returns facets in JS-index form, plus the raw values needed for resolution.
 */
export function detectRawFacets(text: string): DetectedFacet[] {
	const urlRanges: Array<{ jsStart: number; jsEnd: number }> = [];
	const facets: DetectedFacet[] = [];

	// 1. URLs first.
	const urlRe = /https?:\/\/[^\s]+/g;
	let m: RegExpExecArray | null;
	while ((m = urlRe.exec(text)) !== null) {
		const raw = stripTrailingUrlPunctuation(m[0]);
		if (!raw) continue;
		const jsStart = m.index;
		const jsEnd = jsStart + raw.length;
		urlRanges.push({ jsStart, jsEnd });
		facets.push({
			kind: 'link',
			jsStart,
			jsEnd,
			raw,
			index: { byteStart: byteOffset(text, jsStart), byteEnd: byteOffset(text, jsEnd) },
			features: [{ $type: 'app.bsky.richtext.facet#link', uri: raw }],
		});
	}

	// 2. Mentions: @handle, preceded by start or a non-word character
	// (so an email address like a@b.com is not a mention).
	const mentionRe = /@([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)+)/g;
	while ((m = mentionRe.exec(text)) !== null) {
		const jsStart = m.index;
		if (jsStart > 0 && /[A-Za-z0-9_.-]/.test(text[jsStart - 1])) continue;
		if (isInsideRange(jsStart, urlRanges)) continue;
		const jsEnd = jsStart + m[0].length;
		facets.push({
			kind: 'mention',
			jsStart,
			jsEnd,
			raw: m[1],
			index: { byteStart: byteOffset(text, jsStart), byteEnd: byteOffset(text, jsEnd) },
			features: [], // filled in by buildFacets once the DID is known
		});
	}

	// 3. Tags: #word, preceded by start or a non-word character.
	const tagRe = /#([\p{L}\p{N}_]+)/gu;
	while ((m = tagRe.exec(text)) !== null) {
		const jsStart = m.index;
		if (jsStart > 0 && /[\p{L}\p{N}_]/u.test(text[jsStart - 1])) continue;
		if (isInsideRange(jsStart, urlRanges)) continue;
		const tag = m[1];
		if (countGraphemes(tag) > 64) {
			throw new Error(`Bluesky hashtag "#${tag}" is over the 64-grapheme limit.`);
		}
		const jsEnd = jsStart + m[0].length;
		facets.push({
			kind: 'tag',
			jsStart,
			jsEnd,
			raw: tag,
			index: { byteStart: byteOffset(text, jsStart), byteEnd: byteOffset(text, jsEnd) },
			features: [{ $type: 'app.bsky.richtext.facet#tag', tag }],
		});
	}

	// Sort by byteStart, discard overlaps (keep the earliest; URLs already won).
	facets.sort((a, b) => a.index.byteStart - b.index.byteStart || a.index.byteEnd - b.index.byteEnd);
	const kept: DetectedFacet[] = [];
	for (const facet of facets) {
		const overlaps = kept.some(
			(k) => facet.index.byteStart < k.index.byteEnd && k.index.byteStart < facet.index.byteEnd,
		);
		if (!overlaps) kept.push(facet);
	}
	return kept;
}

/**
 * Turn detected facets into the facets array for createRecord.
 * `resolvedMentions` maps handle -> DID. Mentions that could not be
 * resolved are dropped (text is kept) and reported in `notes`.
 */
export function buildFacets(
	detected: DetectedFacet[],
	resolvedMentions: Map<string, string>,
): { facets: Facet[]; notes: string[] } {
	const facets: Facet[] = [];
	const notes: string[] = [];
	for (const facet of detected) {
		if (facet.kind === 'mention') {
			const did = resolvedMentions.get(facet.raw);
			if (!did) {
				notes.push(`Dropped mention facet for @${facet.raw}: handle could not be resolved to a DID; text was kept.`);
				continue;
			}
			facets.push({
				index: facet.index,
				features: [{ $type: 'app.bsky.richtext.facet#mention', did }],
			});
		} else {
			facets.push({ index: facet.index, features: facet.features });
		}
	}
	return { facets, notes };
}

/** Resolve the real PDS from a session didDoc, or return null to use the fallback. */
export function resolvePdsFromDidDoc(didDoc: unknown): string | null {
	if (!didDoc || typeof didDoc !== 'object') return null;
	const services = (didDoc as { service?: unknown }).service;
	if (!Array.isArray(services)) return null;
	for (const service of services) {
		if (!service || typeof service !== 'object') continue;
		const { id, type, serviceEndpoint } = service as { id?: unknown; type?: unknown; serviceEndpoint?: unknown };
		if (typeof id === 'string' && id.endsWith('#atproto_pds') && type === 'AtprotoPersonalDataServer') {
			if (typeof serviceEndpoint === 'string' && /^https:\/\/[^/]+(?::\d+)?\/?$/.test(serviceEndpoint)) {
				return serviceEndpoint.replace(/\/+$/, '');
			}
			return null;
		}
	}
	return null;
}

export function normaliseServiceUrl(url: string): string {
	return url.trim().replace(/\/+$/, '');
}

export interface BlueskyPostRecord {
	$type: string;
	text: string;
	createdAt: string;
	facets?: Facet[];
	langs?: string[];
	tags?: string[];
	embed?: unknown;
}

export function buildRecord(
	text: string,
	facets: Facet[],
	langs: string[],
	tags: string[],
	embed?: unknown,
): BlueskyPostRecord {
	validateText(text);
	const record: BlueskyPostRecord = {
		$type: 'app.bsky.feed.post',
		text,
		createdAt: new Date().toISOString(),
	};
	if (facets.length) record.facets = facets;
	if (langs.length) record.langs = langs;
	if (tags.length) record.tags = tags;
	if (embed !== undefined) record.embed = embed;
	return record;
}

/**
 * Format a Bluesky XRPC failure for an n8n error message.
 * Never include tokens or passwords here; callers must only pass
 * status + parsed body (or a plain message), never an Authorization header.
 */
export function formatBlueskyError(
	method: string,
	status: number | undefined,
	body: unknown,
	fallbackMessage: string,
): string {
	let detail = fallbackMessage;
	if (body && typeof body === 'object') {
		const error = (body as { error?: unknown }).error;
		const message = (body as { message?: unknown }).message;
		if (typeof error === 'string' || typeof message === 'string') {
			detail = [error, message].filter((v) => typeof v === 'string' && v).join(' — ');
		}
	} else if (typeof body === 'string' && body) {
		detail = body.slice(0, 500);
	}
	const statusText = status ? ` (${status})` : '';
	return `Bluesky ${method} failed${statusText}: ${detail}`;
}
