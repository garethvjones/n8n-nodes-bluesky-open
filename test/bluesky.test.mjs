import test from 'node:test';
import assert from 'node:assert/strict';
import {
	buildBlockRecord,
	buildExternalEmbed,
	buildFollowRecord,
	buildImageEmbed,
	buildLikeRecord,
	buildPostUri,
	buildRecordEmbed,
	buildRecordWithMedia,
	buildRepostRecord,
	clampLimit,
	filterNotifications,
	findRecordsForPost,
	findRecordsForSubject,
	isDid,
	isValidRkey,
	parseAtUri,
	parseCommaList,
	parseFeedReference,
	parsePostReference,
	parseRecordReference,
	resolveActorList,
	subjectDidOfRecord,
	subjectUriOfRecord,
	summariseNotification,
} from '../dist/nodes/Bluesky/bluesky.js';
import { buildRecord } from '../dist/nodes/Bluesky/richtext.js';

test('parseAtUri splits a post URI and rejects bad URIs', () => {
	assert.deepEqual(parseAtUri('at://did:plc:abc/app.bsky.feed.post/3xyz'), {
		did: 'did:plc:abc',
		collection: 'app.bsky.feed.post',
		rkey: '3xyz',
	});
	assert.equal(parseAtUri('https://example.com/x'), null);
	assert.equal(parseAtUri('at://did:plc:abc/app.bsky.feed.post'), null);
	assert.equal(parseAtUri(''), null);
});

test('parseCommaList and clampLimit', () => {
	assert.deepEqual(parseCommaList('a.bsky.social, did:plc:x , ,b.example'), ['a.bsky.social', 'did:plc:x', 'b.example']);
	assert.deepEqual(parseCommaList(''), []);
	assert.equal(clampLimit(25), 25);
	assert.equal(clampLimit(0), 1);
	assert.equal(clampLimit(500), 100);
	assert.equal(clampLimit(NaN, 10), 10);
	assert.equal(isDid('did:plc:abc'), true);
	assert.equal(isDid('alice.bsky.social'), false);
});

test('resolveActorList: handles resolve to DIDs, DIDs pass through, bad handles throw', async () => {
	const resolveHandle = async (handle) => {
		if (handle === 'alice.bsky.social') return 'did:plc:alice';
		if (handle === 'bob.bsky.social') return 'did:plc:bob';
		return null;
	};
	assert.deepEqual(
		await resolveActorList(['alice.bsky.social', 'did:plc:bob', 'bob.bsky.social'], resolveHandle),
		['did:plc:alice', 'did:plc:bob', 'did:plc:bob'],
	);
	await assert.rejects(
		() => resolveActorList(['alice.bsky.social', 'ghost.bsky.social'], resolveHandle),
		/Bluesky could not resolve handle "ghost\.bsky\.social"/,
	);
	await assert.rejects(
		() => resolveActorList(['alice.bsky.social', ' '], resolveHandle),
		/An actor \(handle or DID\) is required/,
	);
});

test('like / repost records use strongRef subjects', () => {
	const subject = { uri: 'at://did:plc:abc/app.bsky.feed.post/3xyz', cid: 'bafy123' };
	assert.deepEqual(buildLikeRecord(subject, '2026-11-07T00:00:00.000Z'), {
		$type: 'app.bsky.feed.like',
		subject,
		createdAt: '2026-11-07T00:00:00.000Z',
	});
	assert.equal(buildRepostRecord(subject).$type, 'app.bsky.feed.repost');
});

test('follow / block records use a DID subject', () => {
	assert.equal(buildFollowRecord('did:plc:abc').$type, 'app.bsky.graph.follow');
	assert.equal(buildFollowRecord('did:plc:abc').subject, 'did:plc:abc');
	assert.equal(buildBlockRecord('did:plc:abc').$type, 'app.bsky.graph.block');
});

test('image embed: 1–4 images, alt required, empty alt allowed', () => {
	const blob = { $type: 'blob', ref: { $link: 'bafy' }, mimeType: 'image/jpeg', size: 123 };
	const embed = buildImageEmbed([{ blob, alt: 'A mushroom' }]);
	assert.equal(embed.$type, 'app.bsky.embed.images');
	assert.equal(embed.images[0].alt, 'A mushroom');
	assert.deepEqual(buildImageEmbed([{ blob, alt: '' }]).images[0].alt, '');
	assert.throws(() => buildImageEmbed([]), /1–4/);
	assert.throws(
		() => buildImageEmbed([1, 2, 3, 4, 5].map(() => ({ blob, alt: 'x' }))),
		/1–4/,
	);
});

test('link card embed requires uri, title and description', () => {
	const embed = buildExternalEmbed({ uri: 'https://example.com', title: 'T', description: 'D' });
	assert.equal(embed.$type, 'app.bsky.embed.external');
	assert.equal(embed.external.uri, 'https://example.com');
	assert.throws(() => buildExternalEmbed({ uri: '', title: 'T', description: 'D' }), /URI, a title/);
});

test('quote and recordWithMedia embeds use a strong reference', () => {
	const ref = { uri: 'at://did:plc:abc/app.bsky.feed.post/3xyz', cid: 'bafy123' };
	assert.deepEqual(buildRecordEmbed(ref), {
		$type: 'app.bsky.embed.record',
		record: { uri: ref.uri, cid: ref.cid },
	});
	const withMedia = buildRecordWithMedia(ref, { $type: 'app.bsky.embed.images', images: [] });
	assert.equal(withMedia.$type, 'app.bsky.embed.recordWithMedia');
	assert.equal(withMedia.media.$type, 'app.bsky.embed.images');
});

test('buildRecord carries an embed through to the post record', () => {
	const embed = buildExternalEmbed({ uri: 'https://example.com', title: 'T', description: 'D' });
	const record = buildRecord('Hello #test', [], [], [], embed);
	assert.equal(record.embed, embed);
	assert.equal(record.$type, 'app.bsky.feed.post');
});

test('notification filtering: mentions+replies only by default, counts cover all reasons, quotes out', () => {
	const items = [
		{ uri: 'at://did:plc:x/app.bsky.notification/1', reason: 'mention', author: { did: 'did:plc:a', handle: 'alice.example' }, record: { text: 'hi @fungi', subject: { uri: 'at://did:plc:a/app.bsky.feed.post/1', cid: 'c1' } }, isRead: false, indexedAt: '2026-11-07T00:00:00.000Z' },
		{ uri: 'at://did:plc:x/app.bsky.notification/2', reason: 'like', author: { did: 'did:plc:b', handle: 'bob.example' }, record: {}, isRead: false, indexedAt: '2026-11-07T00:01:00.000Z' },
		{ uri: 'at://did:plc:x/app.bsky.notification/3', reason: 'quote', author: { did: 'did:plc:c', handle: 'carol.example' }, record: { text: 'quoting', subject: { uri: 'at://did:plc:c/app.bsky.feed.post/2', cid: 'c2' } }, isRead: true, indexedAt: '2026-11-07T00:02:00.000Z' },
		{ uri: 'at://did:plc:x/app.bsky.notification/4', reason: 'reply', author: { did: 'did:plc:d', handle: 'dan.example' }, record: { text: 'great post', subject: { uri: 'at://did:plc:d/app.bsky.feed.post/3', cid: 'c3' } }, isRead: false, indexedAt: '2026-11-07T00:03:00.000Z' },
	];
	const { filtered, counts } = filterNotifications(items, ['mention', 'reply']);
	assert.deepEqual(counts, { mention: 1, like: 1, quote: 1, reply: 1 });
	assert.deepEqual(
		filtered.map((f) => f.reason),
		['mention', 'reply'],
	);
	assert.equal(filtered[0].authorHandle, 'alice.example');
	assert.equal(filtered[0].postUri, 'at://did:plc:a/app.bsky.feed.post/1');
	assert.equal(filtered[0].postCid, 'c1');
	// Explicitly including quote brings it back.
	const withQuote = filterNotifications(items, ['mention', 'reply', 'quote']);
	assert.equal(withQuote.filtered.length, 3);
});

test('summariseNotification falls back to the notification URI when there is no subject', () => {
	const s = summariseNotification({ uri: 'at://did:plc:x/app.bsky.notification/9', reason: 'follow', author: { did: 'did:plc:z', handle: 'zoe.example' }, isRead: true, indexedAt: '2026-11-07T00:00:00.000Z' });
	assert.equal(s.postUri, 'at://did:plc:x/app.bsky.notification/9');
	assert.equal(s.text, '');
	assert.equal(s.isRead, true);
});

// v0.3.0 — post references: full AT-URI, bsky.app URL, or bare rkey.
const fakeResolve = async (handle) => (handle === 'alice.bsky.social' ? 'did:plc:alice' : null);
const OWN = 'did:plc:own';

test('isValidRkey and buildPostUri', () => {
	assert.equal(isValidRkey('3mzsq5l3afl2d'), true);
	assert.equal(isValidRkey('a'), true);
	assert.equal(isValidRkey('bad rkey!'), false);
	assert.equal(isValidRkey('a/b'), false);
	assert.equal(isValidRkey(''), false);
	assert.equal(isValidRkey('x'.repeat(65)), false);
	assert.equal(buildPostUri('did:plc:own', '3mzsq5l3afl2d'), 'at://did:plc:own/app.bsky.feed.post/3mzsq5l3afl2d');
});

test('parsePostReference: full AT-URI, DID and handle forms', async () => {
	assert.equal(
		await parsePostReference('at://did:plc:alice/app.bsky.feed.post/3mzsq5l3afl2d', OWN, fakeResolve),
		'at://did:plc:alice/app.bsky.feed.post/3mzsq5l3afl2d',
	);
	assert.equal(
		await parsePostReference('at://alice.bsky.social/app.bsky.feed.post/3mzsq5l3afl2d', OWN, fakeResolve),
		'at://did:plc:alice/app.bsky.feed.post/3mzsq5l3afl2d',
	);
	await assert.rejects(
		() => parsePostReference('at://unknown.bsky.social/app.bsky.feed.post/3mzsq5l3afl2d', OWN, fakeResolve),
		/could not resolve handle/,
	);
});

test('parsePostReference: bsky.app URLs (handle, DID, trailing slash, query string, http)', async () => {
	const expected = 'at://did:plc:alice/app.bsky.feed.post/3mzsq5l3afl2d';
	assert.equal(await parsePostReference('https://bsky.app/profile/alice.bsky.social/post/3mzsq5l3afl2d', OWN, fakeResolve), expected);
	assert.equal(await parsePostReference('https://bsky.app/profile/did:plc:alice/post/3mzsq5l3afl2d', OWN, fakeResolve), expected);
	assert.equal(await parsePostReference('https://bsky.app/profile/alice.bsky.social/post/3mzsq5l3afl2d/', OWN, fakeResolve), expected);
	assert.equal(await parsePostReference('https://bsky.app/profile/alice.bsky.social/post/3mzsq5l3afl2d?foo=bar', OWN, fakeResolve), expected);
	assert.equal(await parsePostReference('http://bsky.app/profile/alice.bsky.social/post/3mzsq5l3afl2d', OWN, fakeResolve), expected);
	await assert.rejects(
		() => parsePostReference('https://bsky.app/profile/alice.bsky.social/post/3mzsq5l3afl2d/extra', OWN, fakeResolve),
		/looks like https:\/\/bsky\.app\/profile/,
	);
});

test('parsePostReference: bare rkey means the credential account’s own post', async () => {
	assert.equal(
		await parsePostReference('3mzsq5l3afl2d', OWN, fakeResolve),
		'at://did:plc:own/app.bsky.feed.post/3mzsq5l3afl2d',
	);
});

test('parsePostReference: invalid inputs are rejected with clear errors', async () => {
	await assert.rejects(() => parsePostReference('', OWN, fakeResolve), /required/);
	await assert.rejects(() => parsePostReference('   ', OWN, fakeResolve), /required/);
	await assert.rejects(
		() => parsePostReference('https://example.com/profile/alice.bsky.social/post/3mzsq5l3afl2d', OWN, fakeResolve),
		/Only bsky\.app post URLs/,
	);
	await assert.rejects(
		() => parsePostReference('https://bsky.app/profile/alice.bsky.social/post/bad rkey!', OWN, fakeResolve),
		/not a valid post ID/,
	);
	await assert.rejects(
		() => parsePostReference('at://did:plc:alice/app.bsky.feed.like/3mzsq5l3afl2d', OWN, fakeResolve),
		/not a app\.bsky\.feed\.post record/,
	);
	await assert.rejects(
		() => parsePostReference('at://did:plc:alice/app.bsky.feed.post', OWN, fakeResolve),
		/not a valid at:\/\/ URI/,
	);
	await assert.rejects(() => parsePostReference('bad rkey!', OWN, fakeResolve), /not a valid post ID/);
	await assert.rejects(() => parsePostReference('a/b', OWN, fakeResolve), /not a valid post ID/);
});

test('parseRecordReference: like/repost records take an AT-URI or a bare rkey, never a post URL', async () => {
	const like = 'app.bsky.feed.like';
	assert.equal(
		await parseRecordReference('at://did:plc:own/app.bsky.feed.like/3mzsq5l3afl2d', OWN, like, fakeResolve),
		'at://did:plc:own/app.bsky.feed.like/3mzsq5l3afl2d',
	);
	assert.equal(
		await parseRecordReference('3mzsq5l3afl2d', OWN, like, fakeResolve),
		'at://did:plc:own/app.bsky.feed.like/3mzsq5l3afl2d',
	);
	await assert.rejects(
		() => parseRecordReference('https://bsky.app/profile/alice.bsky.social/post/3mzsq5l3afl2d', OWN, like, fakeResolve),
		/does not identify a app\.bsky\.feed\.like record/,
	);
	await assert.rejects(
		() => parseRecordReference('at://did:plc:own/app.bsky.feed.post/3mzsq5l3afl2d', OWN, like, fakeResolve),
		/not a app\.bsky\.feed\.like record/,
	);
});

// v0.3.0 usability amendment — simpler references (Gareth, Nov 8):
// feed URLs, record lookup by subject, blank Actor means the
// credential account (the blank-Actor rule itself lives in the node,
// which resolves an empty input to the session DID).

test('parseFeedReference: AT-URI and bsky.app feed URLs', async () => {
	const expected = 'at://did:plc:alice/app.bsky.feed.generator/aaabbbccc';
	assert.equal(
		await parseFeedReference('at://did:plc:alice/app.bsky.feed.generator/aaabbbccc', fakeResolve),
		expected,
	);
	assert.equal(
		await parseFeedReference('at://alice.bsky.social/app.bsky.feed.generator/aaabbbccc', fakeResolve),
		expected,
	);
	assert.equal(
		await parseFeedReference('https://bsky.app/profile/alice.bsky.social/feed/aaabbbccc', fakeResolve),
		expected,
	);
	assert.equal(
		await parseFeedReference('https://bsky.app/profile/did:plc:alice/feed/aaabbbccc', fakeResolve),
		expected,
	);
	assert.equal(
		await parseFeedReference('https://bsky.app/profile/alice.bsky.social/feed/aaabbbccc/', fakeResolve),
		expected,
	);
	assert.equal(
		await parseFeedReference('https://bsky.app/profile/alice.bsky.social/feed/aaabbbccc?x=1', fakeResolve),
		expected,
	);
	assert.equal(
		await parseFeedReference('http://bsky.app/profile/alice.bsky.social/feed/aaabbbccc', fakeResolve),
		expected,
	);
});

test('parseFeedReference: bad host, wrong collection, bare rkey and empty input are rejected', async () => {
	await assert.rejects(
		() => parseFeedReference('https://example.com/profile/alice.bsky.social/feed/aaabbbccc', fakeResolve),
		/Only bsky\.app feed URLs/,
	);
	await assert.rejects(
		() => parseFeedReference('https://bsky.app/profile/alice.bsky.social/post/3mzsq5l3afl2d', fakeResolve),
		/looks like https:\/\/bsky\.app\/profile/,
	);
	await assert.rejects(
		() => parseFeedReference('at://did:plc:alice/app.bsky.feed.post/3mzsq5l3afl2d', fakeResolve),
		/not a app\.bsky\.feed\.generator record/,
	);
	await assert.rejects(() => parseFeedReference('aaabbbccc', fakeResolve), /not a feed reference/);
	await assert.rejects(() => parseFeedReference('', fakeResolve), /required/);
	await assert.rejects(
		() => parseFeedReference('https://bsky.app/profile/alice.bsky.social/feed/bad rkey!', fakeResolve),
		/not a valid feed ID/,
	);
});

test('record subjects: like/repost records carry subject.uri, follow/block records carry a DID subject', () => {
	assert.equal(
		subjectUriOfRecord({ subject: { uri: 'at://did:plc:a/app.bsky.feed.post/1', cid: 'c1' } }),
		'at://did:plc:a/app.bsky.feed.post/1',
	);
	assert.equal(subjectUriOfRecord({ subject: 'did:plc:a' }), '');
	assert.equal(subjectUriOfRecord({}), '');
	assert.equal(subjectUriOfRecord(null), '');
	assert.equal(subjectDidOfRecord({ subject: 'did:plc:b' }), 'did:plc:b');
	assert.equal(subjectDidOfRecord({ subject: { uri: 'at://did:plc:a/app.bsky.feed.post/1' } }), '');
	assert.equal(subjectDidOfRecord({}), '');
});

test('findRecordsForPost: every like for a post is returned (the double-like case), others ignored', () => {
	const post = 'at://did:plc:a/app.bsky.feed.post/1';
	const other = 'at://did:plc:a/app.bsky.feed.post/2';
	const records = [
		{ uri: 'at://did:plc:own/app.bsky.feed.like/aaa', value: { subject: { uri: post, cid: 'c1' } } },
		{ uri: 'at://did:plc:own/app.bsky.feed.like/bbb', value: { subject: { uri: other, cid: 'c2' } } },
		{ uri: 'at://did:plc:own/app.bsky.feed.like/ccc', value: { subject: { uri: post, cid: 'c1' } } },
		{ uri: 'at://did:plc:own/app.bsky.feed.like/ddd', value: { subject: 'did:plc:x' } },
		{ uri: 'at://did:plc:own/app.bsky.feed.like/eee', value: {} },
		{ value: { subject: { uri: post, cid: 'c1' } } },
	];
	assert.deepEqual(findRecordsForPost(records, post), [
		'at://did:plc:own/app.bsky.feed.like/aaa',
		'at://did:plc:own/app.bsky.feed.like/ccc',
	]);
	assert.deepEqual(findRecordsForPost(records, 'at://did:plc:a/app.bsky.feed.post/9'), []);
	assert.deepEqual(findRecordsForPost([], post), []);
});

test('findRecordsForSubject: the follow/block record for a DID is returned, others ignored', () => {
	const records = [
		{ uri: 'at://did:plc:own/app.bsky.graph.follow/aaa', value: { subject: 'did:plc:alice' } },
		{ uri: 'at://did:plc:own/app.bsky.graph.follow/bbb', value: { subject: 'did:plc:bob' } },
		{ uri: 'at://did:plc:own/app.bsky.graph.follow/ccc', value: { subject: { uri: 'at://did:plc:a/app.bsky.feed.post/1' } } },
		{ uri: 'at://did:plc:own/app.bsky.graph.follow/ddd', value: {} },
		{ value: { subject: 'did:plc:alice' } },
	];
	assert.deepEqual(findRecordsForSubject(records, 'did:plc:alice'), [
		'at://did:plc:own/app.bsky.graph.follow/aaa',
	]);
	assert.deepEqual(findRecordsForSubject(records, 'did:plc:carol'), []);
	assert.deepEqual(findRecordsForSubject([], 'did:plc:alice'), []);
});
