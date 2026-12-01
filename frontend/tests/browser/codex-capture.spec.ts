import { readFile } from 'node:fs/promises';
import { test, expect } from './fixtures/test';
import { json } from './fixtures/api';
import { readDrafts } from './helpers/recovery';
import { selectLocation, uploadPhoto } from './helpers/scan';

test('a Codex link imports grouped photos into a recovered Capture draft', async ({
	api,
	page,
}) => {
	const importKey = 'a'.repeat(43);
	const photo = await readFile(
		new URL('../../../tests/assets/single_item_single_image.jpg', import.meta.url)
	);
	await page.route('**/api/capture/imports/photos/*', (route) =>
		route.fulfill({ contentType: 'image/jpeg', body: photo })
	);
	api.on('POST', '/api/capture/imports/claim', (request) => {
		expect(request.headers()['x-capture-import']).toBe(importKey);
		return json({ names: ['front.jpg', 'label.jpg'], group_sizes: [2] });
	});
	let completed = false;
	api.on('DELETE', '/api/capture/imports', (request) => {
		expect(request.headers()['x-capture-import']).toBe(importKey);
		completed = true;
		return { status: 204, contentType: 'application/json', body: '' };
	});

	await selectLocation(page);
	await uploadPhoto(page);
	await expect(page.getByAltText('Captured 1', { exact: true })).toBeVisible();
	const savedDraft = async () => (await readDrafts(page, 'deployment:user:g1'))[0];
	await expect
		.poll(savedDraft)
		.toMatchObject({ images: [{ filename: 'multi_item_single_image.jpg' }] });
	await page.goto(`/#capture-import=${importKey}`);
	await expect(page.getByText('Photos from Codex are ready to import in Capture.')).toBeVisible();
	await page.getByRole('button', { name: 'Resume Session' }).click();
	await page.getByRole('button', { name: 'Import photos from Codex' }).click();
	await expect(page.getByAltText('Captured 2', { exact: true })).toBeVisible();
	await expect.poll(() => completed).toBe(true);
	await expect.poll(savedDraft).toMatchObject({
		images: [
			{ filename: 'front.jpg', additionalFilenames: ['label.jpg'] },
			{ filename: 'multi_item_single_image.jpg' },
		],
	});
	await page.getByRole('button', { name: 'Expand options' }).first().click();
	await expect(page.getByAltText('Additional 1', { exact: true })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Import photos from Codex' })).toHaveCount(0);
});
