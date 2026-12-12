import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { filter, firstValueFrom } from 'rxjs';

import type { StoreDatabase } from '@wcpos/database';

import {
	dropReturnedStoredValueSale,
	dropStoredValueSale,
	markStoredValueConfirmed,
	observeStoredValueSales,
	readReturnedStoredValueLines,
	readStoredValueSales,
	recordStoredValueSent,
} from '../../src/store-local';

addRxPlugin(RxDBLocalDocumentsPlugin);
let db: StoreDatabase;
beforeEach(async () => {
	db = (await createRxDatabase({
		name: `sales${Math.random().toString(36).slice(2)}`,
		storage: getRxStorageMemory(),
		localDocuments: true,
		multiInstance: false,
	})) as unknown as StoreDatabase;
});
afterEach(async () => {
	await db.remove();
});

const sale = (key: string, orderUuid = 'order') => ({
	orderUuid,
	saleId: `${orderUuid}:sv:0`,
	display: 'Gift card ••••1234',
	balanceAfter: '0.00',
	body: {
		confirm_key: key,
		order_id: 1842,
		draft_rev: 'sha256:r1',
		redeem: '30.00',
		instrument: {
			extension: 'pimwick/pw-gift-cards',
			identifier_type: 'code',
			code: '1234',
			mode: 'follow',
		} as const,
	},
});

it('records sent before any answer', async () => {
	const sent = sale('key');
	await recordStoredValueSent(db, sent);
	expect(await readStoredValueSales(db, 'order')).toEqual([
		{
			...sent,
			state: 'sent',
			lineId: null,
			amount: null,
			sentAt: expect.stringMatching(/^\d{4}-.*Z$/),
		},
	]);
	const revised = { ...sent, body: { ...sent.body, draft_rev: 'sha256:r2', redeem: '29.50' } };
	await recordStoredValueSent(db, revised);
	expect(await readStoredValueSales(db, 'order')).toEqual([expect.objectContaining(revised)]);
});

const line = { lineId: '418', amount: '30.00' };

it('marks confirmed with the line', async () => {
	await recordStoredValueSent(db, sale('key'));
	const [sent] = await readStoredValueSales(db, 'order');
	await markStoredValueConfirmed(db, 'order', 'key', line);
	expect(await readStoredValueSales(db, 'order')).toEqual([
		{ ...sent, ...line, state: 'confirmed' },
	]);
});

it('a confirm takes its line off the returned list', async () => {
	await dropReturnedStoredValueSale(db, 'order', 'old', line.lineId);
	expect(await readReturnedStoredValueLines(db, 'order')).toEqual([line.lineId]);
	await recordStoredValueSent(db, sale('key'));
	const [sent] = await readStoredValueSales(db, 'order');
	await markStoredValueConfirmed(db, 'order', 'key', line);
	const doc = await db.getLocal<{ returned: Record<string, string[]> }>('stored-value-sales');
	expect(doc!.toJSON(true).data.returned).not.toHaveProperty('order');
	expect(await readStoredValueSales(db, 'order')).toEqual([
		{ ...sent, ...line, state: 'confirmed' },
	]);
});

it('a confirm of another line keeps the returned mark', async () => {
	await dropReturnedStoredValueSale(db, 'order', 'old', line.lineId);
	await recordStoredValueSent(db, sale('key'));
	await markStoredValueConfirmed(db, 'order', 'key', { ...line, lineId: '419' });
	expect(await readReturnedStoredValueLines(db, 'order')).toEqual([line.lineId]);
});

it('drop removes only that key', async () => {
	await recordStoredValueSent(db, sale('first'));
	await recordStoredValueSent(db, sale('second'));
	await recordStoredValueSent(db, sale('first', 'other'));
	await dropStoredValueSale(db, 'order', 'first');
	expect(await readStoredValueSales(db, 'order')).toEqual([
		expect.objectContaining(sale('second')),
	]);
	expect(await readStoredValueSales(db, 'other')).toEqual([
		expect.objectContaining(sale('first', 'other')),
	]);
});

it("observe emits the order's list", async () => {
	const sales = observeStoredValueSales(db, 'order');
	expect(await firstValueFrom(sales)).toEqual([]);
	await recordStoredValueSent(db, sale('other', 'other'));
	const next = firstValueFrom(sales.pipe(filter((entries) => entries.length > 0)));
	await recordStoredValueSent(db, sale('key'));
	expect(await next).toEqual([expect.objectContaining(sale('key'))]);
});
