#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const origin = new URL(process.argv[2] ?? '');
if (origin.protocol !== 'https:' || origin.href !== `${origin.origin}/`) {
	throw new Error('Provide the HTTPS origin of Homebox Companion.');
}

const tool = {
	name: 'send_photos',
	description:
		'Stage user-requested local photos in Homebox Companion. Use the exact absolute file paths referenced by the user. Each inner array represents views of one item, with the primary photo first. Return the Capture link for the user to open.',
	inputSchema: {
		type: 'object',
		properties: {
			photo_groups: {
				type: 'array',
				minItems: 1,
				items: { type: 'array', minItems: 1, items: { type: 'string' } },
			},
		},
		required: ['photo_groups'],
		additionalProperties: false,
	},
	annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

async function loadPhoto(path) {
	if (typeof path !== 'string' || !isAbsolute(path) || !(await stat(path)).isFile()) {
		throw new Error('Provide the absolute path of each local photo.');
	}
	const blob = await openAsBlob(path);
	const bytes = Buffer.from(await blob.slice(0, 16).arrayBuffer());
	const ascii = (start, end) => bytes.toString('ascii', start, end);
	const heif = ascii(4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1)$/.test(ascii(8, 12));
	const webp = ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
	const jpeg = bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
	const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
	const gif = ['GIF87a', 'GIF89a'].includes(ascii(0, 6));
	if (!(heif || webp || jpeg || png || gif)) {
		throw new Error(`${basename(path)} is not a supported photo.`);
	}
	return blob;
}

async function getUploadToken() {
	try {
		const { stdout } = await promisify(execFile)('/usr/bin/security', [
			'find-generic-password',
			'-s',
			'homebox-companion.codex-upload',
			'-a',
			origin.origin,
			'-w',
		]);
		const token = stdout.trim();
		if (/^[A-Za-z0-9_-]{43}$/.test(token)) return token;
	} catch {
		// Avoid returning output from the Keychain command to the chat.
	}
	throw new Error('The Companion upload credential is unavailable in this Mac’s Keychain.');
}

async function sendPhotos(groups) {
	if (!Array.isArray(groups) || !groups.length || groups.some((group) => !Array.isArray(group) || !group.length)) {
		throw new Error('Provide at least one group of local photo paths.');
	}
	const body = new FormData();
	body.set('group_sizes', JSON.stringify(groups.map((group) => group.length)));
	for (const path of groups.flat()) {
		try {
			body.append('files', await loadPhoto(path), basename(path));
		} catch (error) {
			if (error.code) throw new Error(`The local file could not be opened: ${basename(path)}.`);
			throw error;
		}
	}

	const token = await getUploadToken();
	const response = await fetch(new URL('/api/capture/imports', origin), {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'X-Companion-Request': '1' },
		body,
		redirect: 'error',
		signal: AbortSignal.timeout(120_000),
	});
	const result = await response.json().catch(() => null);
	if (!response.ok) {
		throw new Error(typeof result?.detail === 'string' ? result.detail : `Upload failed (${response.status}).`);
	}
	if (!/^[A-Za-z0-9_-]{43}$/.test(result?.id) || result.photo_count !== groups.flat().length) {
		throw new Error('Companion returned an invalid import receipt.');
	}
	const url = new URL(`/#capture-import=${result.id}`, origin).href;
	return { photo_count: result.photo_count, url };
}

function reply(id, value) {
	process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...value }) + '\n');
}

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		reply(null, { error: { code: -32700, message: 'Invalid JSON' } });
		continue;
	}
	if (message?.id === undefined) continue;

	const { id, method, params } = message;
	if (method === 'initialize') {
		reply(id, {
			result: {
				protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
				capabilities: { tools: {} },
				serverInfo: { name: 'homebox-companion-capture', version: '1.0.0' },
			},
		});
	} else if (method === 'ping') {
		reply(id, { result: {} });
	} else if (method === 'tools/list') {
		reply(id, { result: { tools: [tool] } });
	} else if (method === 'tools/call' && params?.name === tool.name) {
		try {
			const staged = await sendPhotos(params.arguments?.photo_groups);
			reply(id, {
				result: {
					content: [{ type: 'text', text: JSON.stringify(staged) }],
					structuredContent: staged,
				},
			});
		} catch (error) {
			reply(id, { result: { isError: true, content: [{ type: 'text', text: error.message }] } });
		}
	} else {
		reply(id, { error: { code: -32601, message: 'Unknown method or tool' } });
	}
}
