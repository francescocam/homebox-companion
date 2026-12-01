import { request, requestBlobUrl } from '$lib/api/client';
import { validateCaptureImage } from '$lib/utils/validateCaptureImage';

const storageKey = 'hbc-capture-import';
const endpoint = '/capture/imports';
let inMemoryKey: string | null = null;

export function rememberCaptureImport(hash: string): void {
	const key = new URLSearchParams(hash.slice(1)).get('capture-import');
	if (!key || !/^[A-Za-z0-9_-]{43}$/.test(key)) return;
	inMemoryKey = key;
	try {
		sessionStorage.setItem(storageKey, key);
	} catch {
		// Still allow navigation in this tab when browser storage is disabled.
	}
}

export function pendingCaptureImport(): string | null {
	try {
		return inMemoryKey ?? sessionStorage.getItem(storageKey);
	} catch {
		return inMemoryKey;
	}
}

export function forgetCaptureImport(key: string): void {
	if (pendingCaptureImport() !== key) return;
	inMemoryKey = null;
	try {
		sessionStorage.removeItem(storageKey);
	} catch {
		// The in-memory reference has already been cleared.
	}
}

export async function loadCaptureImport(
	key: string,
	maxFiles: number,
	maxFileSizeMb: number,
	signal: AbortSignal
): Promise<File[][]> {
	const headers = { 'X-Capture-Import': key };
	const batch = await request<{ names: string[]; group_sizes: number[] }>(`${endpoint}/claim`, {
		method: 'POST',
		headers,
		signal,
	});

	if (batch.names.length > maxFiles) {
		throw new Error('This import exceeds the remaining photo limit for this capture.');
	}

	const photos: File[] = [];
	for (const [index, name] of batch.names.entries()) {
		const photo = await requestBlobUrl(`${endpoint}/photos/${index}`, { headers, signal });
		try {
			const blob = await (await fetch(photo.url, { signal })).blob();
			photos.push(
				await validateCaptureImage(new File([blob], name, { type: blob.type }), maxFileSizeMb)
			);
		} finally {
			photo.revoke();
		}
	}

	let offset = 0;
	return batch.group_sizes.map((size) => {
		const group = photos.slice(offset, offset + size);
		offset += size;
		return group;
	});
}

export function completeCaptureImport(key: string): Promise<void> {
	return request<void>(endpoint, { method: 'DELETE', headers: { 'X-Capture-Import': key } });
}
