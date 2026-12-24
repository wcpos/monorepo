// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addRxPlugin, createRxDatabase, type RxCollection, type RxDatabase } from 'rxdb';
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateZSchemaStorage } from 'rxdb/plugins/validate-z-schema';

import { yieldToEventLoop } from '../event-loop-yield';
import {
	type CoverageLaneDocument,
	coverageLaneSchema,
	type CoverageRecordDocument,
	coverageRecordSchema,
} from './coverage-schema';
import { RxCoverageRepository } from './persistence';

vi.mock('../event-loop-yield', () => ({ yieldToEventLoop: vi.fn().mockResolvedValue(undefined) }));
addRxPlugin(RxDBMigrationSchemaPlugin);

const retention = { nowMs: 1000, retainStaleForMs: 500 };
const record = (documentId: string, freshUntilMs = 499): CoverageRecordDocument => ({
	coverageKey: `products::${documentId}`,
	collectionName: 'products',
	documentId,
	coveredQueryKeys: ['browse'],
	freshUntilMs,
	updatedAtMs: 1,
	schemaVersion: 2,
});
const expired = Array.from({ length: 250 }, (_, i) => record(String(1000 + i)));
const lane = (queryKey: string, freshUntilMs = 499): CoverageLaneDocument => ({
	laneKey: `products::${queryKey}`,
	collectionName: 'products',
	queryKey,
	complete: true,
	expectedRecordIds: ['1000'],
	freshUntilMs,
	updatedAtMs: 1,
	schemaVersion: 3,
});
const removal = (key: string, documentType = 'record') => ({
	documentType,
	collection: 'products',
	key,
	action: 'remove',
	reason: 'coverage is stale beyond retention window',
});

// findByIds returns a query synchronously. Finish the competing write before it reads storage.
function beforeBatchRead<T>(collection: RxCollection<T>, change: () => Promise<unknown>) {
	const find = collection.findByIds.bind(collection);
	return vi.spyOn(collection, 'findByIds').mockImplementationOnce((ids) => {
		const query = find(ids);
		const exec = query.exec.bind(query);
		vi.spyOn(query, 'exec').mockImplementationOnce(async () => {
			await change();
			return exec();
		});
		return query;
	});
}

describe('coverage compaction batches', () => {
	let db: RxDatabase<{
		coverageRecords: RxCollection<CoverageRecordDocument>;
		coverageLanes: RxCollection<CoverageLaneDocument>;
	}>;
	let repository: RxCoverageRepository;
	let sequence = 0;

	beforeEach(async () => {
		db = await createRxDatabase({
			name: `coveragecompactionbatch${sequence++}`,
			storage: wrappedValidateZSchemaStorage({ storage: getRxStorageMemory() }),
			multiInstance: false,
		});
		await db.addCollections({
			coverageRecords: { schema: coverageRecordSchema },
			coverageLanes: { schema: coverageLaneSchema },
		} as never);
		repository = new RxCoverageRepository(db);
		vi.mocked(yieldToEventLoop).mockClear();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await db.close();
	});

	it('deletes only records beyond the window in document order, one read and write per page', async () => {
		const records = db.coverageRecords;
		const kept = [1001, 1500, 501, 999, 500].map((time, i) => record(String(i), time));
		await records.bulkInsert([...kept, ...expired.slice().reverse()]);
		const snapshot = async () => (await records.find().exec()).map((doc) => doc.toJSON(true));
		const before = (await snapshot()).filter((doc) => doc.freshUntilMs >= 500);
		expect(before).toHaveLength(5);
		const writes = vi.spyOn(records.storageInstance, 'bulkWrite');
		const reads = vi.spyOn(records, 'findByIds');
		const single = vi.spyOn(records, 'findOne');

		const { removed } = await repository.compactRetention(retention);

		expect(await snapshot()).toEqual(before);
		expect(removed).toEqual(expired.map(({ documentId }) => removal(documentId)));
		expect(writes.mock.calls.map(([rows, context]) => [context, rows.length])).toEqual([
			['coverage-record-compaction', 100],
			['coverage-record-compaction', 100],
			['coverage-record-compaction', 50],
		]);
		expect(reads).toHaveBeenCalledTimes(3);
		expect(single).not.toHaveBeenCalled();
	});

	it.each([
		{ field: 'freshUntilMs', patch: { freshUntilMs: 1500 } },
		{ field: 'coveredQueryKeys', patch: { coveredQueryKeys: ['browse', 'extra'] } },
	])('keeps a record whose $field changed after planning', async ({ patch }) => {
		const records = db.coverageRecords;
		await records.bulkInsert([record('1'), record('2')]);
		const competing = await records.findOne('products::1').exec(true);
		const writes = vi.spyOn(records.storageInstance, 'bulkWrite');
		const reads = beforeBatchRead(records, () => competing.incrementalPatch(patch));

		const { removed } = await repository.compactRetention(retention);

		expect(removed).toEqual([removal('2')]);
		expect((await records.find().exec()).map((doc) => doc.toJSON())).toEqual([
			{ ...record('1'), ...patch },
		]);
		expect(reads).toHaveBeenCalledOnce();
		const batches = writes.mock.calls.filter(
			([, context]) => context === 'coverage-record-compaction'
		);
		expect(batches.map(([rows]) => rows.map((row) => row.document.documentId))).toEqual([['2']]);
	});

	it.each([true, false])(
		'rechecks a 409 against the new revision (content changed: %s)',
		async (changed) => {
			const records = db.coverageRecords;
			await records.bulkInsert([record('1'), record('2')]);
			const competing = await records.findOne('products::1').exec(true);
			const original = records.storageInstance.bulkWrite.bind(records.storageInstance);
			const reads = vi.spyOn(records, 'findByIds');
			const single = vi.spyOn(records, 'findOne');
			vi.spyOn(records.storageInstance, 'bulkWrite').mockImplementationOnce(
				async (rows, context) => {
					expect(rows[0].previous).toEqual(competing.toJSON(true));
					await competing.incrementalPatch({ freshUntilMs: changed ? 1500 : 499 });
					const result = await original(rows, context);
					expect(result.error.map((row) => row.status)).toEqual([409]);
					return result;
				}
			);

			const { removed } = await repository.compactRetention(retention);

			expect(removed).toEqual(changed ? [removal('2')] : [removal('1'), removal('2')]);
			expect((await records.find().exec()).map((doc) => doc.toJSON())).toEqual(
				changed ? [record('1', 1500)] : []
			);
			expect(reads).toHaveBeenCalledOnce();
			expect(single).toHaveBeenCalledExactlyOnceWith('products::1');
		}
	);

	it('skips an empty batch when another writer already deleted the record', async () => {
		const records = db.coverageRecords;
		const competing = await records.insert(record('1'));
		const writes = vi.spyOn(records.storageInstance, 'bulkWrite');
		beforeBatchRead(records, () => competing.remove());

		const { removed } = await repository.compactRetention(retention);

		expect(removed).toEqual([]);
		expect(await records.find().exec()).toEqual([]);
		expect(writes).toHaveBeenCalledOnce();
		expect(writes.mock.calls[0][1]).not.toBe('coverage-record-compaction');
	});

	it('stops at a 422 in batch two and leaves the remaining records and lanes for the next pass', async () => {
		const records = db.coverageRecords;
		await records.bulkInsert(expired);
		await db.coverageLanes.bulkInsert([lane('a'), lane('b')]);
		const reads = vi.spyOn(records, 'findByIds');
		const laneWrites = vi.spyOn(db.coverageLanes.storageInstance, 'bulkWrite');
		const original = records.storageInstance.bulkWrite.bind(records.storageInstance);
		const writes = vi.spyOn(records.storageInstance, 'bulkWrite');
		writes.mockImplementationOnce(original).mockImplementationOnce(async (rows, context) => ({
			error: [
				{
					status: 422,
					isError: true,
					documentId: rows[0].document.coverageKey,
					writeRow: rows[0],
					context,
					schema: records.schema.jsonSchema,
					validationErrors: [{ field: 'coverageKey', message: 'refused' }],
				},
			],
		}));

		await expect(repository.compactRetention(retention)).rejects.toMatchObject({
			status: 422,
			failedIds: ['products::1100'],
		});
		expect(reads).toHaveBeenCalledTimes(2);
		expect(writes).toHaveBeenCalledTimes(2);
		expect(laneWrites).not.toHaveBeenCalled();
		expect((await records.find().exec()).map((doc) => doc.toJSON())).toEqual(expired.slice(100));
		expect(await db.coverageLanes.find().exec()).toHaveLength(2);

		const { removed, documents } = await repository.compactRetention(retention);
		expect(removed).toEqual([
			...expired.slice(100).map(({ documentId }) => removal(documentId)),
			removal('a', 'lane'),
			removal('b', 'lane'),
		]);
		expect(documents).toEqual({ records: [], lanes: [] });
	});

	it('batches expired lanes and keeps fresh lanes and changed expected ids', async () => {
		const lanes = db.coverageLanes;
		await lanes.bulkInsert([lane('a'), lane('b'), lane('c'), lane('d', 1500)]);
		const competing = await lanes.findOne('products::b').exec(true);
		const patch = { expectedRecordIds: ['1000', '1001'] };
		const reads = beforeBatchRead(lanes, () => competing.incrementalPatch(patch));
		const writes = vi.spyOn(lanes.storageInstance, 'bulkWrite');

		const { removed } = await repository.compactRetention(retention);

		expect(removed).toEqual([removal('a', 'lane'), removal('c', 'lane')]);
		expect((await lanes.find().exec()).map((doc) => doc.toJSON())).toEqual([
			{ ...lane('b'), ...patch },
			lane('d', 1500),
		]);
		expect(reads).toHaveBeenCalledOnce();
		const batches = writes.mock.calls.filter(
			([, context]) => context === 'coverage-lane-compaction'
		);
		expect(batches.map(([rows]) => rows.map((row) => row.document.queryKey))).toEqual([['a', 'c']]);
	});

	it('skips both batch reads and writes when nothing expired', async () => {
		await db.coverageRecords.insert(record('1', 500));
		await db.coverageLanes.insert(lane('a', 1500));
		const records = vi.spyOn(db.coverageRecords, 'findByIds');
		const lanes = vi.spyOn(db.coverageLanes, 'findByIds');
		const recordWrites = vi.spyOn(db.coverageRecords.storageInstance, 'bulkWrite');
		const laneWrites = vi.spyOn(db.coverageLanes.storageInstance, 'bulkWrite');

		expect((await repository.compactRetention(retention)).removed).toEqual([]);
		expect(records).not.toHaveBeenCalled();
		expect(lanes).not.toHaveBeenCalled();
		expect(recordWrites).not.toHaveBeenCalled();
		expect(laneWrites).not.toHaveBeenCalled();
	});

	it('yields once after each batch, including the last partial batch', async () => {
		await db.coverageRecords.bulkInsert(expired);
		const writes = vi.spyOn(db.coverageRecords.storageInstance, 'bulkWrite');
		const reads = vi.spyOn(db.coverageRecords, 'findByIds');
		await repository.compactRetention(retention);
		expect(reads).toHaveBeenCalledTimes(3);
		expect(writes).toHaveBeenCalledTimes(3);
		expect(yieldToEventLoop).toHaveBeenCalledTimes(3);
	});
});
