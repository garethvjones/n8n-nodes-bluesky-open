import { ICredentialTestRequest, ICredentialType, INodeProperties } from 'n8n-workflow';

/**
 * Bluesky Open API credential.
 *
 * Deliberately minimal, and deliberately WITHOUT any token fields:
 * no accessJwt, no refreshJwt, no preAuthentication. The node logs in
 * with identifier + app password on every execution (fresh createSession)
 * and discards both tokens when that execution ends. That is the whole
 * point of this node: it cannot go stale the way a cached-token
 * credential can.
 *
 * The test request below is a real createSession call, so testing the
 * credential does validate the identifier and app password (unlike a
 * test that only checks the host is reachable). It counts as one login
 * against Bluesky's createSession limits, which is negligible at
 * normal use.
 */
export class BlueskyOpenApi implements ICredentialType {
	name = 'blueskyOpenApi';
	displayName = 'Bluesky Open API';
	icon = 'file:bluesky.svg' as const;
	documentationUrl = 'https://github.com/example/n8n-nodes-bluesky-open#readme';
	properties: INodeProperties[] = [
		{
			displayName: 'PDS Server URL',
			name: 'pdsServer',
			type: 'string',
			default: 'https://bsky.social',
			required: true,
			description:
				'Entryway for Bluesky-hosted accounts, or the account’s real PDS for self-hosted accounts. The node resolves the real PDS from the session DID document when available and uses it for createRecord; this URL is the login host and the fallback.',
		},
		{
			displayName: 'Identifier',
			name: 'identifier',
			type: 'string',
			default: '',
			required: true,
			placeholder: 'example.bsky.social',
			description: 'Handle or DID of the account that will post.',
		},
		{
			displayName: 'App Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'App password created in Bluesky Settings → Privacy and security → App passwords. Never use the main account password. The value is masked in the UI and encrypted at rest by n8n; it is never written into workflow JSON, output, or logs by this node.',
		},
	];
	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{ $credentials.pdsServer.trim().replace(/\\/+$/, "") }}',
			url: '/xrpc/com.atproto.server.createSession',
			method: 'POST',
			body: {
				// Strip whitespace like the old node did: a copy-pasted app
				// password with a stray space must not fail as Unauthorized.
				identifier: '={{ (typeof $credentials.identifier === "string" ? $credentials.identifier : "").replace(/\\s+/g, "") }}',
				password: '={{ (typeof $credentials.password === "string" ? $credentials.password : "").replace(/\\s+/g, "") }}',
			},
		},
	};
}
