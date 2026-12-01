import type { Page, Request } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures/test';
import { json } from './fixtures/api';
import { createdItem, detectedItems } from './fixtures/data';
import { readDrafts } from './helpers/recovery';
import { analyzePhotos, selectLocation, uploadPhoto } from './helpers/scan';

async function readStoredSession(page: Page) {
	const drafts = await readDrafts(page, 'deployment:user:g1');
	return drafts[0] ?? null;
}

async function createConfirmedScan(page: Page, itemName: string, manufacturer?: string) {
	await selectLocation(page);
	await uploadPhoto(page);
	await analyzePhotos(page);
	await page.getByLabel('Name').fill(itemName);
	if (manufacturer) {
		await page.getByRole('button', { name: 'Extended Fields' }).click();
		await page.getByLabel('Manufacturer').fill(manufacturer);
	}
	await page.getByRole('button', { name: 'Confirm' }).click();
	await expect(page).toHaveURL(/\/summary$/);
}

test('reediting a confirmed item preserves its asset ID and edited custom fields through submission', async ({
	page,
	api,
}) => {
	const creations: unknown[] = [];
	const updates: unknown[] = [];
	api.on('POST', '/api/tools/vision/detect', () =>
		json({
			...detectedItems(['Desk lamp']),
			items: [{ name: 'Desk lamp', quantity: 1, custom_fields: { Warranty: 'One year' } }],
		})
	);
	api.on('POST', '/api/items', (request) => {
		creations.push(request.postDataJSON());
		return json(createdItem('lamp-1'));
	});
	api.on('POST', '/api/items/lamp-1/attachments', () => json({}));
	api.on('PUT', '/api/items/lamp-1', (request) => {
		updates.push(request.postDataJSON());
		return json({});
	});

	await selectLocation(page);
	await uploadPhoto(page);
	await analyzePhotos(page);
	await page.getByLabel('Asset ID', { exact: true }).fill('000-042');
	await page.getByLabel('Warranty', { exact: true }).fill('Two years');
	await page.getByRole('button', { name: 'Confirm', exact: true }).click();
	await expect(page).toHaveURL(/\/summary$/);
	await page.getByRole('button', { name: 'Edit item', exact: true }).click();
	await expect(page.getByLabel('Asset ID', { exact: true })).toHaveValue('000-042');
	await expect(page.getByLabel('Warranty', { exact: true })).toHaveValue('Two years');
	await page.getByLabel('Name', { exact: true }).fill('Edited desk lamp');
	await page.getByRole('button', { name: 'Confirm', exact: true }).click();
	await page.getByRole('button', { name: /Submit All Items/ }).click();
	await expect(page).toHaveURL(/\/success$/);
	expect(creations).toEqual([
		expect.objectContaining({
			items: [
				expect.objectContaining({
					name: 'Edited desk lamp',
					custom_fields: { Warranty: 'Two years' },
				}),
			],
		}),
	]);
	expect(updates).toEqual([{ assetId: '000-042' }]);
});

test('submits a corrected item to the selected location with its photo', async ({ page, api }) => {
	const creations: unknown[] = [];
	const uploads: Request[] = [];
	api.on('POST', '/api/tools/vision/detect', () => json(detectedItems(['Unlabeled lamp'])));
	api.on('POST', '/api/items', (request) => {
		creations.push(request.postDataJSON());
		return json(createdItem('lamp-1'));
	});
	api.on('POST', '/api/items/lamp-1/attachments', (request) => {
		uploads.push(request);
		return json({});
	});

	await createConfirmedScan(page, 'Desk lamp', 'Lumina');
	await page.getByRole('button', { name: /Submit All Items/ }).click();

	await expect(page).toHaveURL(/\/success$/);
	await expect(page.getByRole('heading', { name: 'Success!' })).toBeVisible();
	await expect(page.getByText('1 item added to Storage')).toBeVisible();
	expect(creations).toEqual([
		{
			location_id: 'loc-1',
			items: [
				expect.objectContaining({
					name: 'Desk lamp',
					manufacturer: 'Lumina',
				}),
			],
		},
	]);
	expect(uploads).toHaveLength(1);
	expect(uploads[0].headers()['content-type']).toContain('multipart/form-data');
	expect(uploads[0].postDataBuffer()?.byteLength).toBeGreaterThan(0);
});

test('reload recovers a UI-created scan and its confirmed edits', async ({ page, api }) => {
	api.allowPageError(/navigation aborted/);
	api.on('POST', '/api/tools/vision/detect', () => json(detectedItems(['Unlabeled camera'])));

	await createConfirmedScan(page, 'Recovered camera', 'Acme Optics');
	await expect
		.poll(async () => readStoredSession(page))
		.toMatchObject({
			confirmedItems: [
				expect.objectContaining({ name: 'Recovered camera', manufacturer: 'Acme Optics' }),
			],
		});

	await page.reload();
	await expect(page).toHaveURL(/\/location$/);
	await page.getByRole('button', { name: 'Resume Session' }).click();
	await expect(page).toHaveURL(/\/summary$/);
	await expect(page.getByText('Recovered camera', { exact: true })).toBeVisible();
	await page.getByRole('button', { name: 'Edit item' }).click();
	await expect(page.getByLabel('Manufacturer')).toHaveValue('Acme Optics');
});

test('recovers cropped primary and additional photos and sends both to analysis', async ({
	page,
	api,
}) => {
	const requests: Request[] = [];
	api.on('POST', '/api/tools/vision/detect', (request) => {
		requests.push(request);
		return json(detectedItems(['Camera']));
	});

	await selectLocation(page);
	await uploadPhoto(page);
	const cropButton = page.getByRole('button', { name: 'Crop image', exact: true });
	const editor = page.getByRole('dialog', { name: 'Crop Photo' });
	const saveCrop = editor.getByRole('button', { name: 'Use Cropped Photo' });
	await cropButton.click();
	await page.keyboard.press('Escape');
	await expect(editor).toBeHidden();
	await expect(cropButton).toBeFocused();

	await cropButton.click();
	await expect(saveCrop).toBeEnabled();
	const canvas = editor.locator('canvas');
	await canvas.scrollIntoViewIfNeeded();
	const bounds = await canvas.boundingBox();
	if (!bounds) throw new Error('Crop canvas is not visible');
	// The initial crop occupies the central 86% of the canvas.
	const eastEdge = bounds.x + bounds.width * 0.93;
	const centerY = bounds.y + bounds.height / 2;
	await page.mouse.move(eastEdge, centerY);
	await page.mouse.down();
	await page.mouse.move(eastEdge - bounds.width * 0.15, centerY);
	await page.mouse.up();
	await saveCrop.click();
	await expect(editor).toBeHidden();

	const primaryFilename = 'multi_item_single_image_cropped.jpg';
	const additionalFilename = 'single_item_multi_image_2_cropped.jpg';
	await page.getByRole('button', { name: 'Expand options' }).click();
	const untouchedFilename = 'single_item_multi_image_1.jpg';
	const additionalPhotos = [
		untouchedFilename,
		'single_item_single_image.jpg',
		'single_item_multi_image_2.jpg',
	].map((filename) => fileURLToPath(new URL(`../../../tests/assets/${filename}`, import.meta.url)));
	await page.locator('input[type="file"]:not([capture])').first().setInputFiles(additionalPhotos);
	await page.getByRole('button', { name: 'Crop additional image' }).nth(2).click();
	await saveCrop.click();
	await expect(editor).toBeHidden();
	await page.getByRole('button', { name: 'Remove additional image' }).nth(1).click();
	await expect
		.poll(() => readStoredSession(page))
		.toMatchObject({
			images: [
				{
					filename: primaryFilename,
					cropTransform: { edited: true, cropAspectRatio: expect.any(Number) },
					additionalFilenames: [untouchedFilename, additionalFilename],
					additionalCropTransforms: [undefined, { edited: true }],
				},
			],
		});

	await page.reload();
	await expect(page).toHaveURL(/\/location$/);
	await page.getByRole('button', { name: 'Resume Session' }).click();
	await expect(page).toHaveURL(/\/capture$/);
	const primary = page.getByRole('img', { name: 'Captured 1' });
	await expect
		.poll(() => primary.evaluate((img: HTMLImageElement) => img.naturalWidth / img.naturalHeight))
		.toBeLessThan(0.95);
	await page.getByRole('button', { name: 'Expand options' }).click();
	await expect(page.getByRole('img', { name: 'Additional 1' })).toBeVisible();
	await expect(page.getByRole('img', { name: 'Additional 2' })).toBeVisible();
	await expect(page.getByText('Crop', { exact: true })).toHaveCount(2);
	await analyzePhotos(page);
	expect(requests).toHaveLength(1);
	expect(requests[0].postData()).toContain(`name="image"; filename="${primaryFilename}"`);
	expect(requests[0].postData()).toContain(
		`name="additional_images"; filename="${additionalFilename}"`
	);
});

test('Start Fresh clears the persisted scan created through the UI', async ({ page, api }) => {
	api.on('POST', '/api/tools/vision/detect', () => json(detectedItems(['Draft radio'])));

	await createConfirmedScan(page, 'Draft radio');
	await expect.poll(async () => readStoredSession(page)).not.toBeNull();

	await page.reload();
	await expect(page).toHaveURL(/\/location$/);
	await page.getByRole('button', { name: 'Start Fresh' }).click();
	await expect.poll(async () => readStoredSession(page)).toBeNull();

	await page.reload();
	await expect(page).toHaveURL(/\/location$/);
	await expect(page.getByRole('button', { name: 'Resume Session' })).toHaveCount(0);
});

test('a late photo upload cannot change which capture is cropped', async ({ page }) => {
	await selectLocation(page);
	await uploadPhoto(page);
	const crop = page.getByRole('button', { name: 'Crop image', exact: true });
	await expect(crop).toHaveCount(1);

	await page.evaluate(() => {
		const decode = window.createImageBitmap.bind(window);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		Object.assign(window, { releaseCropTestUpload: release });
		window.createImageBitmap = (async (...args: Parameters<typeof createImageBitmap>) => {
			await gate;
			return decode(...args);
		}) as typeof createImageBitmap;
	});
	const nextPhoto = fileURLToPath(
		new URL('../../../tests/assets/single_item_single_image.jpg', import.meta.url)
	);
	await page.locator('input[type="file"]').first().setInputFiles(nextPhoto);
	await crop.click();
	const editor = page.getByRole('dialog', { name: 'Crop Photo' });
	await expect(editor.getByText('multi_item_single_image.jpg')).toBeVisible();
	await page.evaluate(() =>
		(window as unknown as { releaseCropTestUpload: () => void }).releaseCropTestUpload()
	);
	await expect(page.getByAltText('Captured 2')).toBeVisible();
	await editor.getByRole('button', { name: 'Use Cropped Photo' }).click();
	await expect(editor).toBeHidden();

	expect(await readStoredSession(page)).toMatchObject({
		images: [
			{ filename: 'single_item_single_image.jpg' },
			{ filename: 'multi_item_single_image_cropped.jpg', cropTransform: { edited: true } },
		],
	});
});
