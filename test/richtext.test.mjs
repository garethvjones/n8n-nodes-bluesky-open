import test from 'node:test';
import assert from 'node:assert/strict';
import {
	byteOffset,
	buildFacets,
	countGraphemes,
	detectRawFacets,
	formatBlueskyError,
	parseLangs,
	parseTags,
	resolvePdsFromDidDoc,
	utf8ByteLength,
	validateText,
} from '../dist/nodes/Bluesky/richtext.js';

test('grapheme counting: ZWJ family emoji is 1 grapheme, not many code units', () => {
	assert.equal(countGraphemes('👨‍👩‍👧‍👧'), 1);
	assert.equal(countGraphemes('hello'), 5);
	assert.equal(countGraphemes('🍄✨'), 2);
});

test('UTF-8 bytes: curly quote and em dash are 3 bytes each', () => {
	assert.equal(utf8ByteLength('’'), 3);
	assert.equal(utf8ByteLength('—'), 3);
	assert.equal(utf8ByteLength('🙂'), 4);
	assert.equal(utf8ByteLength('a'), 1);
});

test('byte offsets after curly quote / em dash (hard-coded, not computed by the code under test)', () => {
	// a(1) ’(3) b(1) space(1) = 6 bytes before '#'
	assert.equal(byteOffset("a’b #x", "a’b #x".indexOf('#')), 6);
	assert.equal(byteOffset('a—b #x', 'a—b #x'.indexOf('#')), 6);
});

test('slime tricksters facets match the known-good Bluesky record', () => {
	const text = 'Slime molds might not wear the fungi label, but they sure know how to confuse us! With their gooey, moldy appearance and penchant for exploring their surroundings, they often get mistaken for their fungal friends. Nature’s little tricksters! 🍄✨ #Mycology #SlimeMolds';
	const facets = detectRawFacets(text).filter((f) => f.kind === 'tag');
	assert.deepEqual(
		facets.map((f) => [f.index.byteStart, f.index.byteEnd, f.raw]),
		[
			[252, 261, 'Mycology'],
			[262, 273, 'SlimeMolds'],
		],
	);
});

test('Fly agaric facets match the known-good record, despite curly quote and em dash', () => {
	const text = 'Ah, the iconic Fly agaric! Its striking red cap is a stunning sight in folklore, but don’t be fooled—this beauty is more of a warning than an invitation. Often linked to magic and mystery, it reminds us that not all that glitters is gold! 🍄✨ #MycologyMagic #FungiFolklore';
	const facets = detectRawFacets(text).filter((f) => f.kind === 'tag');
	assert.deepEqual(
		facets.map((f) => [f.index.byteStart, f.index.byteEnd, f.raw]),
		[
			[251, 265, 'MycologyMagic'],
			[266, 280, 'FungiFolklore'],
		],
	);
});

test('ZWJ emoji before a hashtag: facet starts after the full emoji byte sequence', () => {
	const text = '👨‍👩‍👧‍👧 hello #test';
	// family emoji: 4 person emojis (4 bytes each) + 3 ZWJ (3 bytes each) = 25 bytes,
	// space 1, hello 5, space 1 = 32 bytes before '#'
	const facets = detectRawFacets(text).filter((f) => f.kind === 'tag');
	assert.equal(facets.length, 1);
	assert.equal(facets[0].index.byteStart, 32);
	assert.equal(facets[0].index.byteEnd, 37);
	assert.equal(countGraphemes(text), 13);
});

test('URL facet strips trailing full stop; tag after it is still detected', () => {
	const text = 'See https://example.com. #news';
	const facets = detectRawFacets(text);
	const link = facets.find((f) => f.kind === 'link');
	const tag = facets.find((f) => f.kind === 'tag');
	assert.ok(link);
	assert.equal(link.raw, 'https://example.com');
	assert.ok(tag);
	assert.equal(tag.raw, 'news');
});

test('mention and hashtag inside a URL are discarded, not double-faceted', () => {
	const text = 'See https://example.com/@alice #hi';
	const facets = detectRawFacets(text);
	assert.deepEqual(
		facets.map((f) => f.kind),
		['link', 'tag'],
	);
});

test('unresolvable mention is dropped with a note, text is not changed', () => {
	const text = 'Hello @nobody.example';
	const detected = detectRawFacets(text);
	assert.equal(detected.filter((f) => f.kind === 'mention').length, 1);
	const { facets, notes } = buildFacets(detected, new Map());
	assert.equal(facets.length, 0);
	assert.equal(notes.length, 1);
	assert.match(notes[0], /nobody\.example/);
});

test('resolvable mention becomes a DID facet', () => {
	const text = 'Hello @alice.example';
	const detected = detectRawFacets(text);
	const { facets, notes } = buildFacets(detected, new Map([['alice.example', 'did:plc:example123']]));
	assert.equal(notes.length, 0);
	assert.equal(facets.length, 1);
	assert.deepEqual(facets[0].features, [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:example123' }]);
});

test('validation rejects over-300 graphemes and empty text', () => {
	assert.throws(() => validateText(''), /empty/);
	assert.throws(() => validateText('a'.repeat(301)), /300-grapheme/);
	assert.doesNotThrow(() => validateText('a'.repeat(300)));
});

test('langs max 3 and tags max 8, with clear errors', () => {
	assert.deepEqual(parseLangs('en, fr'), ['en', 'fr']);
	assert.throws(() => parseLangs('en, fr, de, es'), /maximum of 3/);
	assert.throws(() => parseLangs('English'), /BCP-47/);
	assert.deepEqual(parseTags('#fungi, mycology'), ['fungi', 'mycology']);
	assert.throws(() => parseTags('a,b,c,d,e,f,g,h,i'), /maximum of 8/);
});

test('PDS resolution from didDoc, and safe fallbacks', () => {
	const didDoc = {
		id: 'did:plc:example',
		service: [
			{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://example-pds.example/' },
			{ id: '#other', type: 'Other', serviceEndpoint: 'https://other.example' },
		],
	};
	assert.equal(resolvePdsFromDidDoc(didDoc), 'https://example-pds.example');
	assert.equal(resolvePdsFromDidDoc({ service: [] }), null);
	assert.equal(resolvePdsFromDidDoc(null), null);
	assert.equal(
		resolvePdsFromDidDoc({ service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://bad.example/path' }] }),
		null,
	);
});

test('error formatting surfaces status, error code and message', () => {
	const msg = formatBlueskyError('createRecord', 400, { error: 'InvalidRequest', message: "required property 'text' missing" }, 'fallback');
	assert.match(msg, /400/);
	assert.match(msg, /InvalidRequest/);
	assert.match(msg, /required property/);
});
