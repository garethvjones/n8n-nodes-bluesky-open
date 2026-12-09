import {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	NodeApiError,
	NodeConnectionTypes,
	NodeOperationError,
} from 'n8n-workflow';
import {
	buildFacets,
	buildRecord,
	detectRawFacets,
	formatBlueskyError,
	normaliseServiceUrl,
	parseLangs,
	parseTags,
	resolvePdsFromDidDoc,
	validateText,
} from './richtext';
import * as blueskyHelpers from './bluesky';
import { buildPostUri, filterNotifications, findRecordsForPost, findRecordsForSubject, isDid, parseAtUri, parseCommaList, parseFeedReference, parsePostReference, parseRecordReference, type ListedRecord, type RawNotification } from './bluesky';

interface BlueskyCredentials {
	pdsServer: string;
	identifier: string;
	password: string;
}

interface Session {
	did: string;
	accessJwt: string;
	pdsUrl: string;
}

function asObject(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function errorStatusAndBody(error: unknown): { status: number | undefined; body: unknown; message: string } {
	const err = error as {
		statusCode?: unknown;
		status?: unknown;
		response?: { statusCode?: unknown; body?: unknown; data?: unknown };
		error?: unknown;
		message?: unknown;
	};
	const body = err.response?.body ?? err.response?.data ?? err.error;
	const statusRaw = err.statusCode ?? err.status ?? err.response?.statusCode;
	const status = typeof statusRaw === 'number' ? statusRaw : undefined;
	const message = typeof err.message === 'string' ? err.message : 'Unknown error';
	return { status, body, message };
}

async function httpJson(
	context: IExecuteFunctions,
	method: 'GET' | 'POST',
	url: string,
	options: { body?: unknown; headers?: Record<string, string>; qs?: Record<string, string | string[]> } = {},
): Promise<unknown> {
	try {
		// Array params are serialised as repeated keys (?actors=a&actors=b),
		// which is what AT Protocol query endpoints expect — never as one
		// comma-joined value, which the server rejects as a single
		// invalid identifier. Serialised here explicitly rather than
		// relying on the request helper's qs handling.
		let fullUrl = url;
		if (options.qs) {
			const params = new URLSearchParams();
			for (const [key, value] of Object.entries(options.qs)) {
				if (Array.isArray(value)) {
					for (const v of value) params.append(key, v);
				} else {
					params.append(key, value);
				}
			}
			const query = params.toString();
			if (query) fullUrl += (url.includes('?') ? '&' : '?') + query;
		}
		return await context.helpers.httpRequest({
			method,
			url: fullUrl,
			json: true,
			timeout: 30000,
			...(options.body !== undefined ? { body: options.body } : {}),
			...(options.headers ? { headers: options.headers } : {}),
		});
	} catch (error) {
		const { status, body, message } = errorStatusAndBody(error);
		throw new NodeApiError(context.getNode(), {
			message: formatBlueskyError(url, status, body, message),
		});
	}
}

async function createSession(context: IExecuteFunctions, credentials: BlueskyCredentials): Promise<Session> {
	const entryway = normaliseServiceUrl(credentials.pdsServer);
	if (!entryway) throw new NodeOperationError(context.getNode(), 'No PDS server URL is set on the Bluesky credential.');
	const identifier = credentials.identifier.replace(/\s+/g, '');
	const password = credentials.password.replace(/\s+/g, '');
	if (!identifier || !password) {
		throw new NodeOperationError(context.getNode(), 'Both an identifier and an app password are required on the Bluesky credential.');
	}
	let sessionRaw: unknown;
	try {
		sessionRaw = await httpJson(context, 'POST', `${entryway}/xrpc/com.atproto.server.createSession`, {
			body: { identifier, password },
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		throw new NodeApiError(context.getNode(), {
			message: `Bluesky createSession failed: ${message}. Check the credential identifier and app password (use an app password from Bluesky Settings, never the main account password).`,
		});
	}
	const session = asObject(sessionRaw);
	const did = typeof session.did === 'string' ? session.did : '';
	const accessJwt = typeof session.accessJwt === 'string' ? session.accessJwt : '';
	if (!did.startsWith('did:') || !accessJwt) {
		throw new NodeApiError(context.getNode(), {
			message: 'Bluesky createSession did not return a usable DID and access token.',
		});
	}
	const pdsUrl = resolvePdsFromDidDoc(session.didDoc) ?? entryway;
	return { did, accessJwt, pdsUrl };
}

async function resolveHandleDid(context: IExecuteFunctions, handle: string): Promise<string | null> {
	try {
		const result = await httpJson(context, 'GET', 'https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle', {
			qs: { handle },
		});
		const did = asObject(result).did;
		return typeof did === 'string' && did.startsWith('did:') ? did : null;
	} catch {
		return null;
	}
}

/** Resolve a handle or DID to a DID; throws a clear error if it cannot. */
async function resolveActorDid(context: IExecuteFunctions, actor: string): Promise<string> {
	const value = actor.trim();
	if (!value) throw new NodeOperationError(context.getNode(), 'An actor (handle or DID) is required.');
	if (isDid(value)) return value;
	const did = await resolveHandleDid(context, value);
	if (!did) throw new NodeApiError(context.getNode(), { message: `Bluesky could not resolve handle "${value}" to a DID.` });
	return did;
}

export class BlueskyOpen implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Bluesky Open',
		name: 'blueskyOpen',
		icon: { light: 'file:bluesky.svg', dark: 'file:bluesky.dark.svg' },
		group: ['output'],
		version: 1,
		usableAsTool: true,
		subtitle: '={{$parameter["resource"] + ": " + $parameter["operation"]}}',
		description: 'Bluesky via the AT Protocol, with a fresh session on every execution. No cached tokens, no swallowed errors. No Reply action.',
		defaults: {
			name: 'Bluesky Open',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'blueskyOpenApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Feed', value: 'feed' },
					{ name: 'Notification', value: 'notification' },
					{ name: 'Post', value: 'post' },
					{ name: 'User', value: 'user' },
				],
				default: 'post',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['post'] } },
				options: [
					{ name: 'Create a Post', value: 'create', action: 'Create a post' },
					{ name: 'Delete a Post', value: 'delete', action: 'Delete a post' },
					{ name: 'Get a Post', value: 'get', action: 'Get a post' },
					{ name: 'Get a Post Thread', value: 'getThread', action: 'Get a post thread' },
					{ name: 'Get Quotes of a Post', value: 'getQuotes', action: 'Get quotes of a post' },
					{ name: 'Get the Likes of a Post', value: 'getLikes', action: 'Get the likes of a post' },
					{ name: 'Get the Reposts of a Post', value: 'getReposts', action: 'Get the reposts of a post' },
					{ name: 'Like a Post', value: 'like', action: 'Like a post' },
					{ name: 'Repost a Post', value: 'repost', action: 'Repost a post' },
					{ name: 'Search Posts', value: 'search', action: 'Search posts' },
					{ name: 'Unlike a Post', value: 'unlike', action: 'Unlike a post' },
					{ name: 'Unrepost a Post', value: 'unrepost', action: 'Unrepost a post' },
				],
				default: 'create',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['feed'] } },
				options: [
					{ name: 'Get a Custom Feed', value: 'getFeed', action: 'Get a custom feed' },
					{ name: 'Get the Actor Likes', value: 'getActorLikes', action: 'Get the actor likes' },
					{ name: 'Get the Feed of an Account', value: 'getAuthorFeed', action: 'Get the feed of an account' },
					{ name: 'Get the Home Timeline', value: 'getTimeline', action: 'Get the home timeline' },
				],
				default: 'getTimeline',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['notification'] } },
				options: [
					{ name: 'Get Many Notifications', value: 'list', action: 'Get many notifications' },
					{ name: 'Get the Unread Notification Count', value: 'getUnreadCount', action: 'Get the unread notification count' },
					{ name: 'Mark Notifications as Read', value: 'updateSeen', action: 'Mark notifications as read' },
				],
				default: 'list',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['user'] } },
				options: [
					{ name: 'Block a User', value: 'block', action: 'Block a user' },
					{ name: 'Follow a User', value: 'follow', action: 'Follow a user' },
					{ name: 'Get a User', value: 'get', action: 'Get a user' },
					{ name: 'Get Followers', value: 'getFollowers', action: 'Get followers' },
					{ name: 'Get Follows', value: 'getFollows', action: 'Get follows' },
					{ name: 'Get Profiles', value: 'getProfiles', action: 'Get profiles' },
					{ name: 'Get Relationships', value: 'getRelationships', action: 'Get relationships' },
					{ name: 'Mute a User', value: 'mute', action: 'Mute a user' },
					{ name: 'Search Users', value: 'search', action: 'Search users' },
					{ name: 'Unblock a User', value: 'unblock', action: 'Unblock a user' },
					{ name: 'Unfollow a User', value: 'unfollow', action: 'Unfollow a user' },
					{ name: 'Unmute a User', value: 'unmute', action: 'Unmute a user' },
				],
				default: 'get',
			},
			{
				displayName: 'Text',
				name: 'text',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				required: true,
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				description: 'The text of the post, up to 300 graphemes and 3000 UTF-8 bytes. The node never silently truncates.',
			},
			{
				displayName: 'Detect Rich Text',
				name: 'detectFacets',
				type: 'boolean',
				default: true,
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				description: 'Whether to turn links, @mentions and #hashtags in the text into clickable facets, with correct UTF-8 byte offsets. Mentions that cannot be resolved are dropped (text kept) and reported in facetNotes.',
			},
			{
				displayName: 'Languages',
				name: 'langs',
				type: 'string',
				default: '',
				placeholder: 'e.g. en',
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				description: 'Comma-separated BCP-47 language tags, maximum 3. Leave empty to omit langs.',
			},
			{
				displayName: 'Tags',
				name: 'tags',
				type: 'string',
				default: '',
				placeholder: 'e.g. fungi, mycology',
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				description: 'Comma-separated metadata tags, maximum 8, separate from #hashtags in the text. Do not include the leading #.',
			},
			{
				displayName: 'Embed',
				name: 'embedType',
				type: 'options',
				options: [
					{ name: 'Images', value: 'images' },
					{ name: 'Link Card', value: 'linkCard' },
					{ name: 'None', value: 'none' },
					{ name: 'Quote Post', value: 'quote' },
					{ name: 'Quote Post With Images', value: 'quoteWithImages' },
					{ name: 'Quote Post With Link Card', value: 'quoteWithLinkCard' },
				],
				default: 'none',
				displayOptions: { show: { resource: ['post'], operation: ['create'] } },
				description: 'Embed in the post. Images are uploaded as blobs first (com.atproto.repo.uploadBlob, up to 4, each up to 2 MB). No video embed in v0.3.0.',
			},
			{
				displayName: 'Images',
				name: 'images',
				type: 'fixedCollection',
				typeOptions: { multipleValues: true },
				default: {},
				displayOptions: { show: { resource: ['post'], operation: ['create'], embedType: ['images', 'quoteWithImages'] } },
				options: [
					{
						name: 'image',
						displayName: 'Image',
						values: [
							{
								displayName: 'Binary Property',
								name: 'binaryProperty',
								type: 'string',
								default: 'data',
								description: 'Name of the binary property on the input item holding the image (from a previous node, e.g. HTTP Request or Read Binary File)',
							},
							{
								displayName: 'Alt Text',
								name: 'altText',
								type: 'string',
								default: '',
								description: 'Alt text for accessibility. Required — an empty string is allowed, but the field must be present.',
							},
						],
					},
				],
			},
			{
				displayName: 'Link Card URI',
				name: 'linkCardUri',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['create'], embedType: ['linkCard', 'quoteWithLinkCard'] } },
				description: 'The URL the link card points to',
			},
			{
				displayName: 'Link Card Title',
				name: 'linkCardTitle',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['create'], embedType: ['linkCard', 'quoteWithLinkCard'] } },
				description: 'Title shown on the link card. Required by the lexicon.',
			},
			{
				displayName: 'Link Card Description',
				name: 'linkCardDescription',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['create'], embedType: ['linkCard', 'quoteWithLinkCard'] } },
				description: 'Description shown on the link card. Required by the lexicon.',
			},
			{
				displayName: 'Link Card Thumbnail Binary Property',
				name: 'linkCardThumbBinaryProperty',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['create'], embedType: ['linkCard', 'quoteWithLinkCard'] } },
				description: 'Optional binary property holding a thumbnail image (max 1 MB). Leave empty to omit a thumbnail.',
			},
			{
				displayName: 'Quoted Post URI',
				name: 'quoteUri',
				type: 'string',
				default: '',
				placeholder: 'at://did:plc:…/app.bsky.feed.post/…',
				displayOptions: { show: { resource: ['post'], operation: ['create'], embedType: ['quote', 'quoteWithImages', 'quoteWithLinkCard'] } },
				description: 'Post to quote — a full AT-URI (at://did:plc:…/app.bsky.feed.post/…), a bsky.app post URL (https://bsky.app/profile/&lt;handle&gt;/post/…), or just the post ID (e.g. 3mzsq5l3afl2d)',
			},
			{
				displayName: 'Quoted Post CID',
				name: 'quoteCid',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['create'], embedType: ['quote', 'quoteWithImages', 'quoteWithLinkCard'] } },
				description: 'CID of the quoted post (strong reference). If empty, the node fetches it with Get a Post first.',
			},
			{
				displayName: 'Post URI',
				name: 'postUri',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'at://did:plc:…/app.bsky.feed.post/…',
				displayOptions: { show: { resource: ['post'], operation: ['delete', 'getLikes', 'getReposts', 'getThread', 'getQuotes', 'like', 'repost'] } },
				description: 'Post reference — a full AT-URI (at://did:plc:…/app.bsky.feed.post/…), a Bluesky web URL (https://bsky.app/profile/&lt;handle&gt;/post/…), or just the post ID (e.g. 3mzsq5l3afl2d, meaning the credential account’s own post). In a workflow, pass the uri output from a previous node instead of typing it.',
			},
			{
				displayName: 'Post CID',
				name: 'postCid',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['getLikes', 'getReposts', 'getQuotes', 'like', 'repost'] } },
				description: 'CID of the post. Optional: for Like / Repost, if empty the node fetches it with Get a Post first. For Get Likes / Reposts / Quotes it is passed through if given.',
			},
			{
				displayName: 'Post URIs',
				name: 'postUris',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'at://did:plc:…/app.bsky.feed.post/…, at://…',
				displayOptions: { show: { resource: ['post'], operation: ['get'] } },
				description: 'Comma-separated post references, maximum 25. Each may be a full AT-URI, a bsky.app post URL, or just the post ID.',
			},
			{
				displayName: 'Post or Record URI',
				name: 'recordUri',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'https://bsky.app/profile/…/post/… or at://…',
				displayOptions: { show: { resource: ['post'], operation: ['unlike', 'unrepost'] } },
				description: 'Post to unlike or unrepost — a full post AT-URI, a bsky.app post URL, or just the post ID — or the like / repost record itself: its full AT-URI or just its record ID, as returned by Like a Post / Repost a Post. When you give a post, the node finds your like / repost record(s) for it and deletes every match; if you have not liked or reposted that post, it fails with a clear error and deletes nothing. A bare ID is read as a record ID first, then as a post ID.',
			},
			{
				displayName: 'Thread Depth',
				name: 'threadDepth',
				type: 'number',
				default: 6,
				displayOptions: { show: { resource: ['post'], operation: ['getThread'] } },
				description: 'How many levels of replies below the post to return (0–10)',
			},
			{
				displayName: 'Parent Height',
				name: 'threadParentHeight',
				type: 'number',
				default: 3,
				displayOptions: { show: { resource: ['post'], operation: ['getThread'] } },
				description: 'How many parent posts above the post to return (0–10)',
			},
			{
				displayName: 'Search Query',
				name: 'searchQuery',
				type: 'string',
				default: '',
				required: true,
				displayOptions: { show: { resource: ['post'], operation: ['search'] } },
				description: 'Search text for posts',
			},
			{
				displayName: 'Sort',
				name: 'searchSort',
				type: 'options',
				options: [
					{ name: 'Top', value: 'top' },
					{ name: 'Latest', value: 'latest' },
				],
				default: 'top',
				displayOptions: { show: { resource: ['post'], operation: ['search'] } },
			},
			{
				displayName: 'Author',
				name: 'searchAuthor',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['search'] } },
				description: 'Optional handle/DID to restrict search to',
			},
			{
				displayName: 'Tag',
				name: 'searchTag',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['search'] } },
				description: 'Optional hashtag (without #) to restrict search to',
			},
			{
				displayName: 'Language',
				name: 'searchLang',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['search'] } },
				description: 'Optional BCP-47 language tag to restrict search to',
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				typeOptions: {
					minValue: 1,
				},
				default: 50,
				displayOptions: {
					show: {
						resource: ['feed', 'notification', 'user'],
						operation: ['getTimeline', 'getAuthorFeed', 'getFeed', 'getActorLikes', 'list', 'getFollowers', 'getFollows', 'search'],
					},
				},
				description: 'Max number of results to return',
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				typeOptions: {
					minValue: 1,
				},
				default: 50,
				displayOptions: { show: { resource: ['post'], operation: ['getLikes', 'getReposts', 'getQuotes', 'search'] } },
				description: 'Max number of results to return',
			},
			{
				displayName: 'Cursor',
				name: 'cursor',
				type: 'string',
				default: '',
				displayOptions: {
					show: {
						resource: ['feed', 'notification', 'user'],
						operation: ['getTimeline', 'getAuthorFeed', 'getFeed', 'getActorLikes', 'list', 'getFollowers', 'getFollows', 'search'],
					},
				},
				description: 'Pagination cursor from a previous call. Leave empty for the first page.',
			},
			{
				displayName: 'Cursor',
				name: 'cursor',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['post'], operation: ['getLikes', 'getReposts', 'getQuotes', 'search'] } },
				description: 'Pagination cursor from a previous call. Leave empty for the first page.',
			},
			{
				displayName: 'User',
				name: 'actor',
				type: 'string',
				default: '',
				placeholder: 'example.bsky.social',
				displayOptions: { show: { resource: ['feed'], operation: ['getAuthorFeed'] } },
				description: 'Handle or DID of the account. Leave empty for your own account.',
			},
			{
				displayName: 'Filter',
				name: 'authorFeedFilter',
				type: 'options',
				options: [
					{ name: 'Posts and Author Threads', value: 'posts_and_author_threads' },
					{ name: 'Posts With Media', value: 'posts_with_media' },
					{ name: 'Posts With Replies', value: 'posts_with_replies' },
					{ name: 'Posts, No Replies', value: 'posts_no_replies' },
				],
				default: 'posts_no_replies',
				displayOptions: { show: { resource: ['feed'], operation: ['getAuthorFeed'] } },
			},
			{
				displayName: 'Include Pins',
				name: 'includePins',
				type: 'boolean',
				default: false,
				displayOptions: { show: { resource: ['feed'], operation: ['getAuthorFeed'] } },
			},
			{
				displayName: 'Feed URI',
				name: 'feedUri',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'at://did:plc:…/app.bsky.feed.generator/…',
				displayOptions: { show: { resource: ['feed'], operation: ['getFeed'] } },
				description: 'AT-URI of the custom feed generator, or a bsky.app feed URL (https://bsky.app/profile/example.bsky.social/feed/…). A handle in either form is resolved to a DID for you.',
			},
			{
				displayName: 'Algorithm',
				name: 'timelineAlgorithm',
				type: 'string',
				default: '',
				displayOptions: { show: { resource: ['feed'], operation: ['getTimeline'] } },
				description: 'Optional feed algorithm. Leave empty for the default timeline.',
			},
			{
				displayName: 'Reasons',
				name: 'notificationReasons',
				type: 'multiOptions',
				options: [
					{ name: 'Follow', value: 'follow' },
					{ name: 'Like', value: 'like' },
					{ name: 'Mention', value: 'mention' },
					{ name: 'Quote', value: 'quote' },
					{ name: 'Reply', value: 'reply' },
					{ name: 'Repost', value: 'repost' },
					{ name: 'Starter Pack', value: 'starterpack' },
				],
				default: ['mention', 'reply'],
				displayOptions: { show: { resource: ['notification'], operation: ['list'] } },
				description: 'Which notification reasons to return as items. Default is mentions and replies only; likes, reposts and follows appear only in reasonCounts. Quotes are out of v1 unless you explicitly include them here.',
			},
			{
				displayName: 'Priority Only',
				name: 'notificationPriority',
				type: 'boolean',
				default: false,
				displayOptions: { show: { resource: ['notification'], operation: ['list', 'getUnreadCount'] } },
				description: 'Whether to only count / return priority notifications',
			},
			{
				displayName: 'Seen At',
				name: 'seenAt',
				type: 'string',
				default: '',
				placeholder: '2026-11-07T00:00:00.000Z',
				displayOptions: { show: { resource: ['notification'], operation: ['updateSeen'] } },
				description: 'ISO datetime up to which notifications are marked as seen. Leave empty to use the current time. This is a separate, explicit action — fetching notifications never marks them as read.',
			},
			{
				displayName: 'User',
				name: 'actor',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'example.bsky.social',
				displayOptions: { show: { resource: ['user'], operation: ['block', 'follow', 'mute', 'unmute'] } },
				description: 'Handle or DID of the account',
			},
			{
				displayName: 'User',
				name: 'actor',
				type: 'string',
				default: '',
				placeholder: 'example.bsky.social',
				displayOptions: { show: { resource: ['user'], operation: ['get', 'getFollowers', 'getFollows'] } },
				description: 'Handle or DID of the account. Leave empty for your own account.',
			},
			{
				displayName: 'Users',
				name: 'actors',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'alice.bsky.social, bob.bsky.social',
				displayOptions: { show: { resource: ['user'], operation: ['getProfiles', 'getRelationships'] } },
				description: 'Comma-separated handles or DIDs. Get Profiles: maximum 25. Get Relationships: first entry is the account, the rest are the other accounts.',
			},
			{
				displayName: 'User or Record URI',
				name: 'recordUri',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'example.bsky.social or at://did:plc:…/app.bsky.graph.follow/…',
				displayOptions: { show: { resource: ['user'], operation: ['unblock', 'unfollow'] } },
				description: 'User to unblock or unfollow — a handle or DID — or the block / follow record itself: its full AT-URI, as returned by Block a User / Follow a User. When you give a user, the node finds your block / follow record for them and deletes it; if there is none, it fails with a clear error and deletes nothing.',
			},
			{
				displayName: 'Search Query',
				name: 'searchQuery',
				type: 'string',
				default: '',
				required: true,
				displayOptions: { show: { resource: ['user'], operation: ['search'] } },
				description: 'Search text for users',
			},
			{
				displayName: 'Mute Reposts Only',
				name: 'muteOnlyReposts',
				type: 'boolean',
				default: false,
				displayOptions: { show: { resource: ['user'], operation: ['mute'] } },
				description: 'Whether to restrict the mute to the account’s reposts',
			},
			{
				displayName: 'Mute Quote Posts Only',
				name: 'muteOnlyQuoteposts',
				type: 'boolean',
				default: false,
				displayOptions: { show: { resource: ['user'], operation: ['mute'] } },
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const credentials = (await this.getCredentials('blueskyOpenApi')) as unknown as BlueskyCredentials;
		const sessionRef: { current: Session } = { current: await createSession(this, credentials) };

		// v0.3.0: a post/record reference may be a full AT-URI, a
		// bsky.app post URL, or just the record ID (rkey, meaning the
		// credential account's own record). Handles in AT-URIs/URLs
		// are resolved to DIDs; nothing is ever guessed.
		const resolvePostRef = async (input: string): Promise<string> =>
			parsePostReference(input, sessionRef.current.did, (handle) => resolveHandleDid(this, handle));
		const resolveRecordRef = async (input: string, collection: string): Promise<string> =>
			parseRecordReference(input, sessionRef.current.did, collection, (handle) => resolveHandleDid(this, handle));
		const resolveFeedRef = async (input: string): Promise<string> =>
			parseFeedReference(input, (handle) => resolveHandleDid(this, handle));

		/** Actor for a read — blank means the credential account's own DID. */
		const actorOrSelf = (itemIndex: number): string => {
			const actor = (this.getNodeParameter('actor', itemIndex, '') as string).trim();
			return actor || sessionRef.current.did;
		};

		/** True when the input names a post (a bsky.app URL, or an at://
		 * URI in the post collection). Bare IDs are ambiguous — a
		 * like/repost record ID or a post ID — and are resolved
		 * record-first below. */
		const isPostReference = (input: string): boolean => {
			const value = input.trim();
			if (/^https?:\/\//i.test(value)) return true;
			if (value.startsWith('at://')) return parseAtUri(value)?.collection === 'app.bsky.feed.post';
			return false;
		};

		const authed = async (
			method: 'GET' | 'POST',
			path: string,
			options: { body?: unknown; qs?: Record<string, string | string[]> } = {},
		): Promise<unknown> => {
			const call = async (session: Session) =>
				httpJson(this, method, `${session.pdsUrl}/xrpc/${path}`, {
					headers: { Authorization: `Bearer ${session.accessJwt}` },
					...(options.body !== undefined ? { body: options.body } : {}),
					...(options.qs ? { qs: options.qs } : {}),
				});
			try {
				return await call(sessionRef.current);
			} catch (error) {
				const message = error instanceof Error ? error.message : '';
				if (message.includes('(401)') || message.includes('ExpiredToken')) {
					sessionRef.current = await createSession(this, credentials);
					return await call(sessionRef.current);
				}
				throw error instanceof NodeApiError ? error : new NodeApiError(this.getNode(), { message: error instanceof Error ? error.message : String(error) });
			}
		};

		const createRecord = async (collection: string, record: unknown): Promise<Record<string, unknown>> => {
			const response = await authed('POST', 'com.atproto.repo.createRecord', {
				body: { repo: sessionRef.current.did, collection, validate: true, record },
			});
			return asObject(response);
		};

		const deleteRecord = async (uri: string, expectedCollection: string): Promise<void> => {
			const parts = parseAtUri(uri);
			if (!parts) throw new NodeOperationError(this.getNode(), `Record URI "${uri}" is not a valid at:// URI.`);
			if (parts.collection !== expectedCollection) {
				throw new NodeOperationError(
					this.getNode(),
					`Record URI "${uri}" is a ${parts.collection} record, not a ${expectedCollection} record.`,
				);
			}
			if (parts.did !== sessionRef.current.did) {
				throw new NodeOperationError(
					this.getNode(),
					`Record URI "${uri}" belongs to ${parts.did}, not to the credential account ${sessionRef.current.did}. This node only deletes its own account's records.`,
				);
			}
			await authed('POST', 'com.atproto.repo.deleteRecord', {
				body: { repo: parts.did, collection: parts.collection, rkey: parts.rkey },
			});
		};

		/**
		 * The credential account's own records in a collection, newest
		 * first, via com.atproto.repo.listRecords. Pages up to 10 pages /
		 * 1,000 records — enough for a like/unlike lookup on any normal
		 * account; beyond that, pass the record URI instead. Reports
		 * whether the scan stopped with more pages left.
		 */
		const listOwnRecords = async (collection: string): Promise<{ records: ListedRecord[]; truncated: boolean }> => {
			const records: ListedRecord[] = [];
			let cursor = '';
			let truncated = false;
			for (let page = 0; page < 10; page++) {
				const qs: Record<string, string> = {
					repo: sessionRef.current.did,
					collection,
					limit: '100',
					reverse: 'true',
				};
				if (cursor) qs.cursor = cursor;
				const response = await authed('GET', 'com.atproto.repo.listRecords', { qs });
				const raw = asObject(response);
				const entries = Array.isArray(raw.records) ? raw.records : [];
				for (const entry of entries) {
					const rec = asObject(entry);
					records.push({ uri: rec.uri, cid: rec.cid, value: rec.value });
				}
				cursor = typeof raw.cursor === 'string' ? raw.cursor : '';
				if (!cursor) break;
				if (page === 9) truncated = true;
			}
			return { records, truncated };
		};

		/**
		 * Whether a record with this rkey exists in the credential
		 * account's repo. com.atproto.repo.getRecord fails with
		 * RecordNotFound when it does not; any other failure is
		 * rethrown, never mistaken for "missing".
		 */
		const recordExists = async (collection: string, rkey: string): Promise<boolean> => {
			try {
				await authed('GET', 'com.atproto.repo.getRecord', {
					qs: { repo: sessionRef.current.did, collection, rkey },
				});
				return true;
			} catch (error) {
				const message = error instanceof Error ? error.message : '';
				if (/RecordNotFound/i.test(message) || /record not found/i.test(message)) return false;
				throw error instanceof NodeApiError
					? error
					: new NodeApiError(this.getNode(), { message: error instanceof Error ? error.message : String(error) });
			}
		};

		const getPostCid = async (uri: string): Promise<string> => {
			const response = await authed('GET', 'app.bsky.feed.getPosts', { qs: { uris: uri } });
			const posts = asObject(response).posts;
			const first = Array.isArray(posts) ? asObject(posts[0]) : {};
			const cid = typeof first.cid === 'string' ? first.cid : '';
			if (!cid) throw new NodeApiError(this.getNode(), { message: `Bluesky could not find a post at "${uri}".` });
			return cid;
		};

		const uploadBlob = async (buffer: Buffer, mimeType: string): Promise<unknown> => {
			const url = `${sessionRef.current.pdsUrl}/xrpc/com.atproto.repo.uploadBlob`;
			const doUpload = async (token: string) => {
				const response = await fetch(url, {
					method: 'POST',
					headers: { Authorization: `Bearer ${token}`, 'Content-Type': mimeType },
					body: buffer,
				});
				const body = (await response.json().catch(() => null)) as unknown;
				if (!response.ok) {
					throw new NodeApiError(this.getNode(), {
						message: formatBlueskyError(url, response.status, body, `HTTP ${response.status}`),
					});
				}
				return asObject(body).blob;
			};
			try {
				return await doUpload(sessionRef.current.accessJwt);
			} catch (error) {
				const message = error instanceof Error ? error.message : '';
				if (message.includes('(401)') || message.includes('ExpiredToken')) {
					sessionRef.current = await createSession(this, credentials);
					return await doUpload(sessionRef.current.accessJwt);
				}
				throw error instanceof NodeApiError ? error : new NodeApiError(this.getNode(), { message: error instanceof Error ? error.message : String(error) });
			}
		};

		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			try {
				const resource = this.getNodeParameter('resource', itemIndex, 'post') as string;
				const operation = this.getNodeParameter('operation', itemIndex) as string;
				const limitParam = (defaultValue: number): number => {
					try {
						return blueskyHelpers.clampLimit(this.getNodeParameter('limit', itemIndex, defaultValue) as number, defaultValue);
					} catch {
						return defaultValue;
					}
				};
				const cursorParam = (): string => {
					try {
						return (this.getNodeParameter('cursor', itemIndex, '') as string).trim();
					} catch {
						return '';
					}
				};
				const qsWithCursor = (qs: Record<string, string | string[]>): Record<string, string | string[]> => {
					const cursor = cursorParam();
					return cursor ? { ...qs, cursor } : qs;
				};
				const push = (json: IDataObject) => {
					returnData.push({ json, pairedItem: { item: itemIndex } });
				};

				if (resource === 'post') {
					if (operation === 'create') {
						const text = this.getNodeParameter('text', itemIndex, '') as string;
						const detectFacets = this.getNodeParameter('detectFacets', itemIndex, true) as boolean;
						const langs = parseLangs(this.getNodeParameter('langs', itemIndex, '') as string);
						const tags = parseTags(this.getNodeParameter('tags', itemIndex, '') as string);
						validateText(text);
						let facetNotes: string[] = [];
						let facets: ReturnType<typeof buildFacets>['facets'] = [];
						if (detectFacets) {
							const detected = detectRawFacets(text);
							const resolved = new Map<string, string>();
							for (const facet of detected) {
								if (facet.kind === 'mention' && !resolved.has(facet.raw)) {
									const did = await resolveHandleDid(this, facet.raw);
									if (did) resolved.set(facet.raw, did);
								}
							}
							const built = buildFacets(detected, resolved);
							facets = built.facets;
							facetNotes = built.notes;
						}
						const embedType = this.getNodeParameter('embedType', itemIndex, 'none') as string;
						let embed: unknown;
						if (embedType === 'images' || embedType === 'quoteWithImages') {
							const imagesParam = this.getNodeParameter('images', itemIndex, {}) as { image?: Array<{ binaryProperty?: string; altText?: string }> };
							const entries = imagesParam.image ?? [];
							if (entries.length < 1 || entries.length > 4) {
								throw new NodeOperationError(this.getNode(), `Images embed needs 1–4 images, got ${entries.length}.`);
							}
							const uploaded: Array<{ blob: unknown; alt: string }> = [];
							for (const entry of entries) {
								const property = (entry.binaryProperty ?? 'data').trim() || 'data';
								const binary = items[itemIndex].binary?.[property];
								if (!binary) throw new NodeOperationError(this.getNode(), `No binary data found in property "${property}" on the input item.`);
								if (typeof binary.fileSize === 'number' && binary.fileSize > 2000000) {
									throw new NodeOperationError(this.getNode(), `Image in binary property "${property}" is ${binary.fileSize} bytes, over the 2,000,000-byte limit.`);
								}
								const buffer = await this.helpers.getBinaryDataBuffer(itemIndex, property);
								const blob = await uploadBlob(buffer, binary.mimeType || 'image/jpeg');
								uploaded.push({ blob, alt: typeof entry.altText === 'string' ? entry.altText : '' });
							}
							embed = blueskyHelpers.buildImageEmbed(uploaded);
						}
						if (embedType === 'linkCard' || embedType === 'quoteWithLinkCard') {
							const uri = (this.getNodeParameter('linkCardUri', itemIndex, '') as string).trim();
							const title = this.getNodeParameter('linkCardTitle', itemIndex, '') as string;
							const description = this.getNodeParameter('linkCardDescription', itemIndex, '') as string;
							let thumb: unknown;
							const thumbProperty = (this.getNodeParameter('linkCardThumbBinaryProperty', itemIndex, '') as string).trim();
							if (thumbProperty) {
								const binary = items[itemIndex].binary?.[thumbProperty];
								if (!binary) throw new NodeOperationError(this.getNode(), `No binary data found in property "${thumbProperty}" on the input item.`);
								if (typeof binary.fileSize === 'number' && binary.fileSize > 1000000) {
									throw new NodeOperationError(this.getNode(), `Link card thumbnail is ${binary.fileSize} bytes, over the 1,000,000-byte limit.`);
								}
								const buffer = await this.helpers.getBinaryDataBuffer(itemIndex, thumbProperty);
								thumb = await uploadBlob(buffer, binary.mimeType || 'image/jpeg');
							}
							embed = blueskyHelpers.buildExternalEmbed({ uri, title, description, thumb });
						}
						if (embedType === 'quote' || embedType === 'quoteWithImages' || embedType === 'quoteWithLinkCard') {
							const quoteUriRaw = (this.getNodeParameter('quoteUri', itemIndex, '') as string).trim();
							if (!quoteUriRaw) throw new NodeOperationError(this.getNode(), 'A quoted post URI is required for a quote embed.');
							const quoteUri = await resolvePostRef(quoteUriRaw);
							let quoteCid = (this.getNodeParameter('quoteCid', itemIndex, '') as string).trim();
							if (!quoteCid) quoteCid = await getPostCid(quoteUri);
							const quoteRef = { uri: quoteUri, cid: quoteCid };
							embed =
								embedType === 'quote'
									? blueskyHelpers.buildRecordEmbed(quoteRef)
									: blueskyHelpers.buildRecordWithMedia(quoteRef, embed);
						}
						const record = buildRecord(text, facets, langs, tags, embed);
						const response = await createRecord('app.bsky.feed.post', record);
						if (typeof response.uri !== 'string' || !response.uri) {
							throw new NodeApiError(this.getNode(), { message: 'Bluesky createRecord did not return a post URI.' }, { itemIndex });
						}
						push((facetNotes.length ? { ...response, facetNotes } : response) as IDataObject);
					} else if (operation === 'delete') {
						const uri = await resolvePostRef((this.getNodeParameter('postUri', itemIndex, '') as string).trim());
						await deleteRecord(uri, 'app.bsky.feed.post');
						push({ deleted: true, uri, collection: 'app.bsky.feed.post' });
					} else if (operation === 'get') {
						const rawUris = parseCommaList(this.getNodeParameter('postUris', itemIndex, '') as string);
						if (rawUris.length < 1 || rawUris.length > 25) {
							throw new NodeOperationError(this.getNode(), `Get a Post needs 1–25 post references, got ${rawUris.length}.`, { itemIndex });
						}
						const uris: string[] = [];
						for (const rawUri of rawUris) uris.push(await resolvePostRef(rawUri));
						const response = await authed('GET', 'app.bsky.feed.getPosts', { qs: { uris } });
						push(asObject(response) as IDataObject);
					} else if (operation === 'getLikes' || operation === 'getReposts' || operation === 'getQuotes') {
						const uri = await resolvePostRef((this.getNodeParameter('postUri', itemIndex, '') as string).trim());
						const cid = (this.getNodeParameter('postCid', itemIndex, '') as string).trim();
						const method = operation === 'getLikes' ? 'app.bsky.feed.getLikes' : operation === 'getReposts' ? 'app.bsky.feed.getRepostedBy' : 'app.bsky.feed.getQuotes';
						const qs: Record<string, string> = { uri, limit: String(limitParam(25)) };
						if (cid) qs.cid = cid;
						const response = await authed('GET', method, { qs: qsWithCursor(qs) });
						push(asObject(response) as IDataObject);
					} else if (operation === 'getThread') {
						const uri = await resolvePostRef((this.getNodeParameter('postUri', itemIndex, '') as string).trim());
						const depth = Math.min(10, Math.max(0, Math.floor((this.getNodeParameter('threadDepth', itemIndex, 6) as number) || 0)));
						const parentHeight = Math.min(10, Math.max(0, Math.floor((this.getNodeParameter('threadParentHeight', itemIndex, 3) as number) || 0)));
						const response = await authed('GET', 'app.bsky.feed.getPostThread', {
							qs: { uri, depth: String(depth), parentHeight: String(parentHeight) },
						});
						push(asObject(response) as IDataObject);
					} else if (operation === 'like' || operation === 'repost') {
						const uri = await resolvePostRef((this.getNodeParameter('postUri', itemIndex, '') as string).trim());
						let cid = (this.getNodeParameter('postCid', itemIndex, '') as string).trim();
						if (!cid) cid = await getPostCid(uri);
						const subject = { uri, cid };
						const record = operation === 'like' ? blueskyHelpers.buildLikeRecord(subject) : blueskyHelpers.buildRepostRecord(subject);
						const collection = operation === 'like' ? 'app.bsky.feed.like' : 'app.bsky.feed.repost';
						const response = await createRecord(collection, record);
						push(response as IDataObject);
					} else if (operation === 'unlike' || operation === 'unrepost') {
						const rawUri = (this.getNodeParameter('recordUri', itemIndex, '') as string).trim();
						const collection = operation === 'unlike' ? 'app.bsky.feed.like' : 'app.bsky.feed.repost';
						const verb = operation === 'unlike' ? 'liked' : 'reposted';
						const noun = operation === 'unlike' ? 'like' : 'repost';
						if (!rawUri) {
							throw new NodeOperationError(
								this.getNode(),
								`A post or ${noun} record reference is required — a full AT-URI, a bsky.app post URL, or just the post / record ID.`,
								{ itemIndex },
							);
						}
						let postUri: string | undefined;
						let deletedUris: string[];
						if (isPostReference(rawUri)) {
							// Post form: find the caller's like/repost
							// record(s) for it in their own repo and
							// delete every match (the double-like case).
							postUri = await resolvePostRef(rawUri);
							const { records, truncated } = await listOwnRecords(collection);
							deletedUris = findRecordsForPost(records, postUri);
							if (!deletedUris.length) {
								if (truncated) {
									throw new NodeOperationError(
										this.getNode(),
										`No ${noun} for ${postUri} was found in your most recent 1,000 ${noun} records. Pass the ${noun} record URI instead.`,
										{ itemIndex },
									);
								}
								throw new NodeOperationError(this.getNode(), `You have not ${verb} the post ${postUri}. Nothing was deleted.`, { itemIndex });
							}
							for (const uri of deletedUris) await deleteRecord(uri, collection);
						} else if (rawUri.startsWith('at://')) {
							// Record form: full AT-URI, as before.
							const uri = await resolveRecordRef(rawUri, collection);
							await deleteRecord(uri, collection);
							deletedUris = [uri];
						} else {
							// Bare ID: v0.3.0 reads it as a record ID.
							// Keep that — but if no such record exists,
							// read it as a post ID instead.
							const recordUri = await resolveRecordRef(rawUri, collection);
							if (await recordExists(collection, rawUri)) {
								await deleteRecord(recordUri, collection);
								deletedUris = [recordUri];
							} else {
								postUri = buildPostUri(sessionRef.current.did, rawUri);
								const { records, truncated } = await listOwnRecords(collection);
								deletedUris = findRecordsForPost(records, postUri);
								if (!deletedUris.length) {
									if (truncated) {
										throw new NodeOperationError(
											this.getNode(),
											`No ${noun} record with ID "${rawUri}" exists, and no ${noun} for your post ${postUri} was found in your most recent 1,000 ${noun} records. Pass the ${noun} record URI instead.`,
											{ itemIndex },
										);
									}
									throw new NodeOperationError(
										this.getNode(),
										`No ${noun} record with ID "${rawUri}" exists, and you have not ${verb} your post ${postUri} either. Nothing was deleted.`,
										{ itemIndex },
									);
								}
								for (const uri of deletedUris) await deleteRecord(uri, collection);
							}
						}
						const out: IDataObject = {
							deleted: true,
							uris: deletedUris,
							deletedCount: deletedUris.length,
							collection,
						};
						if (deletedUris.length === 1) out.uri = deletedUris[0];
						if (postUri) out.postUri = postUri;
						push(out);
					} else if (operation === 'search') {
						const qs: Record<string, string> = {
							q: this.getNodeParameter('searchQuery', itemIndex, '') as string,
							sort: this.getNodeParameter('searchSort', itemIndex, 'top') as string,
							limit: String(limitParam(25)),
						};
						const author = (this.getNodeParameter('searchAuthor', itemIndex, '') as string).trim();
						const tag = (this.getNodeParameter('searchTag', itemIndex, '') as string).trim();
						const lang = (this.getNodeParameter('searchLang', itemIndex, '') as string).trim();
						if (author) qs.author = author;
						if (tag) qs.tag = tag;
						if (lang) qs.lang = lang;
						const response = await authed('GET', 'app.bsky.feed.searchPosts', { qs: qsWithCursor(qs) });
						push(asObject(response) as IDataObject);
					} else {
						throw new NodeOperationError(this.getNode(), `Unknown Post operation "${operation}".`);
					}
				} else if (resource === 'feed') {
					if (operation === 'getTimeline') {
						const qs: Record<string, string> = { limit: String(limitParam(25)) };
						const algorithm = (this.getNodeParameter('timelineAlgorithm', itemIndex, '') as string).trim();
						if (algorithm) qs.algorithm = algorithm;
						const response = await authed('GET', 'app.bsky.feed.getTimeline', { qs: qsWithCursor(qs) });
						push(asObject(response) as IDataObject);
					} else if (operation === 'getAuthorFeed') {
						const actor = actorOrSelf(itemIndex);
						const qs: Record<string, string> = {
							actor,
							limit: String(limitParam(25)),
							filter: this.getNodeParameter('authorFeedFilter', itemIndex, 'posts_no_replies') as string,
						};
						if (this.getNodeParameter('includePins', itemIndex, false)) qs.includePins = 'true';
						const response = await authed('GET', 'app.bsky.feed.getAuthorFeed', { qs: qsWithCursor(qs) });
						push(asObject(response) as IDataObject);
					} else if (operation === 'getFeed') {
						const feed = await resolveFeedRef((this.getNodeParameter('feedUri', itemIndex, '') as string).trim());
						const response = await authed('GET', 'app.bsky.feed.getFeed', {
							qs: qsWithCursor({ feed, limit: String(limitParam(25)) }),
						});
						push(asObject(response) as IDataObject);
					} else if (operation === 'getActorLikes') {
						// app.bsky.feed.getActorLikes only returns the
						// requesting account's own likes (lexicon: "actor
						// must be the requesting account"), so there is no
						// Actor input — the credential account's DID from
						// the fresh session is used. Asking for another
						// account's likes fails with "Profile not found".
						const response = await authed('GET', 'app.bsky.feed.getActorLikes', {
							qs: qsWithCursor({ actor: sessionRef.current.did, limit: String(limitParam(25)) }),
						});
						push(asObject(response) as IDataObject);
					} else {
						throw new NodeOperationError(this.getNode(), `Unknown Feed operation "${operation}".`);
					}
				} else if (resource === 'notification') {
					if (operation === 'list') {
						const reasons = (this.getNodeParameter('notificationReasons', itemIndex, ['mention', 'reply']) as string[]).filter(Boolean);
						const qs: Record<string, string> = { limit: String(limitParam(25)) };
						if (this.getNodeParameter('notificationPriority', itemIndex, false)) qs.priority = 'true';
						const response = await authed('GET', 'app.bsky.notification.listNotifications', { qs: qsWithCursor(qs) });
						const raw = asObject(response);
						const notifications = Array.isArray(raw.notifications) ? (raw.notifications as RawNotification[]) : [];
						const { filtered, counts } = filterNotifications(notifications, reasons.length ? reasons : ['mention', 'reply']);
						push({
							notifications: filtered as unknown as IDataObject[],
							reasonCounts: counts as IDataObject,
							cursor: typeof raw.cursor === 'string' ? raw.cursor : '',
							seenAt: typeof raw.seenAt === 'string' ? raw.seenAt : '',
						});
					} else if (operation === 'getUnreadCount') {
						const qs: Record<string, string> = {};
						if (this.getNodeParameter('notificationPriority', itemIndex, false)) qs.priority = 'true';
						const response = await authed('GET', 'app.bsky.notification.getUnreadCount', { qs });
						push(asObject(response) as IDataObject);
					} else if (operation === 'updateSeen') {
						let seenAt = (this.getNodeParameter('seenAt', itemIndex, '') as string).trim();
						if (!seenAt) seenAt = new Date().toISOString();
						await authed('POST', 'app.bsky.notification.updateSeen', { body: { seenAt } });
						push({ seenAt, markedAsRead: true });
					} else {
						throw new NodeOperationError(this.getNode(), `Unknown Notification operation "${operation}".`);
					}
				} else if (resource === 'user') {
					if (operation === 'block' || operation === 'follow') {
						const actor = (this.getNodeParameter('actor', itemIndex, '') as string).trim();
						const did = await resolveActorDid(this, actor);
						const record = operation === 'block' ? blueskyHelpers.buildBlockRecord(did) : blueskyHelpers.buildFollowRecord(did);
						const collection = operation === 'block' ? 'app.bsky.graph.block' : 'app.bsky.graph.follow';
						const response = await createRecord(collection, record);
						push(response as IDataObject);
					} else if (operation === 'unblock' || operation === 'unfollow') {
						const raw = (this.getNodeParameter('recordUri', itemIndex, '') as string).trim();
						const collection = operation === 'unblock' ? 'app.bsky.graph.block' : 'app.bsky.graph.follow';
						const noun = operation === 'unblock' ? 'block' : 'follow';
						const notFound =
							operation === 'unblock'
								? `You have not blocked ${raw} — no block record was found. Nothing was deleted.`
								: `You do not follow ${raw} — no follow record was found. Nothing was deleted.`;
						if (!raw) {
							throw new NodeOperationError(this.getNode(), `A user (handle or DID) or a ${noun} record URI is required.`, { itemIndex });
						}
						let actorDid: string | undefined;
						let deletedUris: string[];
						if (raw.startsWith('at://')) {
							// Record form: full AT-URI, as before.
							await deleteRecord(raw, collection);
							deletedUris = [raw];
						} else {
							// User form: resolve the handle/DID, then find
							// the caller's block/follow record for them in
							// their own repo and delete it.
							actorDid = await resolveActorDid(this, raw);
							const { records } = await listOwnRecords(collection);
							deletedUris = findRecordsForSubject(records, actorDid);
							if (!deletedUris.length) {
								throw new NodeOperationError(this.getNode(), notFound, { itemIndex });
							}
							for (const uri of deletedUris) await deleteRecord(uri, collection);
						}
						const out: IDataObject = {
							deleted: true,
							uris: deletedUris,
							deletedCount: deletedUris.length,
							collection,
						};
						if (deletedUris.length === 1) out.uri = deletedUris[0];
						if (actorDid) out.actor = actorDid;
						push(out);
					} else if (operation === 'mute' || operation === 'unmute') {
						const actor = (this.getNodeParameter('actor', itemIndex, '') as string).trim();
						const did = await resolveActorDid(this, actor);
						const method = operation === 'mute' ? 'app.bsky.graph.muteActor' : 'app.bsky.graph.unmuteActor';
						const body: Record<string, unknown> = { actor: did };
						if (operation === 'mute') {
							if (this.getNodeParameter('muteOnlyReposts', itemIndex, false)) body.onlyReposts = true;
							if (this.getNodeParameter('muteOnlyQuoteposts', itemIndex, false)) body.onlyQuoteposts = true;
						}
						await authed('POST', method, { body });
						push({ actor: did, muted: operation === 'mute' });
					} else if (operation === 'get') {
						const actor = actorOrSelf(itemIndex);
						const response = await authed('GET', 'app.bsky.actor.getProfile', { qs: { actor } });
						push(asObject(response) as IDataObject);
					} else if (operation === 'getProfiles') {
						const actors = parseCommaList(this.getNodeParameter('actors', itemIndex, '') as string);
						if (actors.length < 1 || actors.length > 25) {
							throw new NodeOperationError(this.getNode(), `Get Profiles needs 1–25 actors, got ${actors.length}.`, { itemIndex });
						}
						const response = await authed('GET', 'app.bsky.actor.getProfiles', { qs: { actors } });
						push(asObject(response) as IDataObject);
					} else if (operation === 'getFollowers' || operation === 'getFollows') {
						const actor = actorOrSelf(itemIndex);
						const method = operation === 'getFollowers' ? 'app.bsky.graph.getFollowers' : 'app.bsky.graph.getFollows';
						const response = await authed('GET', method, { qs: qsWithCursor({ actor, limit: String(limitParam(25)) }) });
						push(asObject(response) as IDataObject);
					} else if (operation === 'getRelationships') {
						const parts = parseCommaList(this.getNodeParameter('actors', itemIndex, '') as string);
						if (parts.length < 2) {
							throw new NodeOperationError(this.getNode(), 'Get Relationships needs at least 2 actors: the account first, then the other account(s), comma-separated.', { itemIndex });
						}
						// getRelationships requires DIDs for `others`, so
						// resolve any handles first — the same way
						// Follow/Block resolve their User input.
						const dids = await blueskyHelpers.resolveActorList(parts, (handle) => resolveHandleDid(this, handle));
						const response = await authed('GET', 'app.bsky.graph.getRelationships', {
							qs: { actor: dids[0], others: dids.slice(1) },
						});
						push(asObject(response) as IDataObject);
					} else if (operation === 'search') {
						const response = await authed('GET', 'app.bsky.actor.searchActors', {
							qs: qsWithCursor({ q: this.getNodeParameter('searchQuery', itemIndex, '') as string, limit: String(limitParam(25)) }),
						});
						push(asObject(response) as IDataObject);
					} else {
						throw new NodeOperationError(this.getNode(), `Unknown User operation "${operation}".`);
					}
				} else {
					throw new NodeOperationError(this.getNode(), `Unknown resource "${resource}".`);
				}
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: error instanceof Error ? error.message : String(error) },
						pairedItem: { item: itemIndex },
					});
					continue;
				}
				throw new NodeApiError(this.getNode(), {
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return [returnData];
	}
}
