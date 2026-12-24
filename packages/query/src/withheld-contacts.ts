import { deepEqual } from 'rxdb/plugins/utils';
import { skip, Subscription } from 'rxjs';

import type { QueuedMutation } from '@wcpos/sync-core';
import {
	findAllUncached,
	hasPendingLocalWork,
	MUTATION_QUEUE_RXDB_COLLECTION,
	type RxdbSyncEngine,
} from '@wcpos/sync-engine';

import { editStarts, openEdits } from './mutations/open-edits';
import { fetchFreshRecords } from './reads/refresh-demands';
import { receiptEmailQueue } from './receipt-email-queue/commands';
import { clearQueuedAddress, findRowsWithStoredAddress } from './receipt-email-queue/queue';
import { customerLinkChanges, pendingCustomerLinks } from './store-local/new-customer-link';
import {
	addReceiptRows,
	addUnreadCustomers,
	dropReceiptRows,
	dropUnreadCustomers,
	readReceiptRows,
	readUnreadCustomers,
} from './store-local/withheld-marks';

import type { StoreLocalDatabase } from './reads/store-local';
import type { RxCollection } from 'rxdb';

const names = ['customers', 'orders'] as const;
const CUSTOMER_RETRY_MS = 5 * 60 * 1000;
const fields = ['email', 'phone', 'company', 'address_1', 'address_2'];
const addresses = ['billing', 'shipping'];
const indices = ['_billing_address_index', '_shipping_address_index'];
type Payload = Record<string, unknown>;
type Resident = {
	uuid: string;
	remoteId: string | null;
	payload: Payload;
	local?: { dirty?: boolean; pendingMutationIds?: readonly string[] };
};

// Keep the comparison and the deletion on exactly the same set of keys.
function splitContacts(payload: Payload, customer: boolean, keep?: ReadonlySet<string>) {
	const clean = { ...payload };
	const values: Payload = {};
	if (customer && 'email' in clean && !keep?.has('email')) {
		values.email = clean.email;
		delete clean.email;
	}
	for (const key of addresses) {
		if (!clean[key] || typeof clean[key] !== 'object') continue;
		const address = { ...(clean[key] as Payload) };
		for (const field of fields) {
			if (!(field in address) || keep?.has(`${key}.${field}`)) continue;
			values[`${key}.${field}`] = address[field];
			delete address[field];
			clean[key] = address;
		}
	}
	if (Array.isArray(clean.meta_data) && !keep?.has('meta_data')) {
		const removed = clean.meta_data.filter((item) => indices.includes(item?.key));
		if (removed.length) {
			values.meta_data = removed;
			clean.meta_data = clean.meta_data.filter((item) => !indices.includes(item?.key));
		}
	}
	return { values, clean };
}

export function createContactClearer({
	engine,
	storeDB,
	scopeId,
	logger,
}: {
	engine: RxdbSyncEngine;
	storeDB: StoreLocalDatabase;
	scopeId: string;
	logger: { warn(message: string, context?: Record<string, unknown>): void };
}) {
	let current: Subscription | undefined;
	let running = Promise.resolve();
	const watches: Partial<Record<(typeof names)[number], Subscription>> = {};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let retryTimer: ReturnType<typeof setInterval> | undefined;
	let warned = false;
	let interrupt: (() => void) | undefined;
	const candidates = { customers: new Set<string>(), orders: new Set<string>() };
	const waiting = { customers: new Map<string, string>(), orders: new Map<string, string>() };
	const failedResolutions = new Set<string>();
	const remembered = new Set<string>();
	const check = (operation: () => Promise<void>) =>
		operation().catch((error: unknown) => {
			const name = error instanceof Error ? error.name : 'Error';
			logger.warn('Receipt email address check failed', { context: { error: name } });
		});
	const match = (orders: Resident[]) =>
		check(async () => {
			const emails = orders.map(({ remoteId, payload }) => ({
				remoteId,
				email: (payload.billing as Payload)?.email,
			}));
			const ids = await findRowsWithStoredAddress(receiptEmailQueue(storeDB), emails);
			for (const id of ids) remembered.add(id);
			await addReceiptRows(storeDB, scopeId, ids);
		});
	async function clearRemembered(active: () => boolean) {
		await check(async () => {
			for (const id of await readReceiptRows(storeDB, scopeId)) remembered.add(id);
		});
		const cleared: string[] = [];
		for (const id of remembered)
			await check(async () => {
				if (await clearQueuedAddress(receiptEmailQueue(storeDB), id, active)) {
					remembered.delete(id);
					cleared.push(id);
				}
			});
		await check(() => dropReceiptRows(storeDB, scopeId, cleared));
	}

	async function pass(first: boolean, session: Subscription, retry = first) {
		const active = () => !session.closed && engine.status().activeScopeId === scopeId;

		function recheck(readListed: boolean) {
			running = running
				.then(() => pass(false, session, readListed))
				.catch((error) => {
					logger.warn('Contact recheck failed', { context: { error: String(error) } });
				});
		}

		function schedule() {
			clearTimeout(timer);
			timer = setTimeout(() => recheck(false), 1000);
		}

		if (!active()) return;
		const { database } = await engine.whenActive();
		if (!active()) return;
		if (retry) failedResolutions.clear();
		const queue = database.collections[
			MUTATION_QUEUE_RXDB_COLLECTION
		] as RxCollection<QueuedMutation>;
		if (first) {
			warned = false;
			session.add(() => {
				clearInterval(retryTimer);
				retryTimer = undefined;
			});
			session.add(
				queue.$.subscribe(({ documentData: row }) => {
					const name = row.collectionName;
					if (name !== 'customers' && name !== 'orders') return;
					candidates[name].add(row.recordId);
					schedule();
				})
			);
			session.add(customerLinkChanges(storeDB).pipe(skip(1)).subscribe(schedule));
			await clearRemembered(active);
		}
		for (const name of names) {
			const collection = database.collections[name] as RxCollection<Resident>;
			const customer = name === 'customers';
			const listed = new Set(customer ? await readUnreadCustomers(storeDB, scopeId) : []);
			const ids = [...new Set([...candidates[name], ...waiting[name].keys(), ...listed])];
			if (!first && !ids.length) continue;
			candidates[name].clear();
			let starts: Subscription | undefined;
			try {
				const paths = addresses.flatMap((key) => fields.map((field) => `${key}.${field}`));
				if (customer) paths.push('email');
				const editing = new Set(openEdits());
				starts = editStarts.subscribe((id) => editing.add(id));
				const docs = first
					? await findAllUncached(collection, {
							selector: {
								$or: [
									...(listed.size ? [{ uuid: { $in: [...listed] } }] : []),
									...paths.map((path) => ({ [`payload.${path}`]: { $exists: true } })),
									{ 'payload.meta_data': { $elemMatch: { key: { $in: indices } } } },
								],
							},
						})
					: [...(await collection.findByIds(ids).exec()).values()];
				const queued = await findAllUncached(queue, {
					selector: {
						collectionName: name,
						status: { $ne: 'internal' },
						...(!first && { recordId: { $in: ids } }),
					},
				});
				const unsent = new Map<
					string,
					{ rows: QueuedMutation[]; keep: Set<string>; proven?: Payload }
				>();
				for (const row of queued) {
					const data = row.toJSON();
					const work = unsent.get(data.recordId);
					if (work) work.rows.push(data);
					else unsent.set(data.recordId, { rows: [data], keep: new Set() });
				}
				if (first && unsent.size) {
					const missing = new Set(unsent.keys());
					for (const doc of docs) missing.delete(doc.primary);
					if (missing.size)
						docs.push(...(await collection.findByIds([...missing]).exec()).values());
				}
				function unexplained(data: Resident) {
					const work = unsent.get(data.uuid);
					if (!work) return hasPendingLocalWork(data);
					const ids = data.local?.pendingMutationIds ?? [];
					return ids.some((id) => !work.rows.some((row) => row.mutationId === id));
				}
				if (listed.size) {
					const keep = new Set(docs.map((doc) => doc.primary));
					for (const row of queued) {
						const { status, mutationId, recordId, operation } = row.toJSON();
						if (status !== 'conflicted' || !listed.has(recordId)) continue;
						if (operation === 'delete') continue;
						if (failedResolutions.has(mutationId)) continue;
						if (!active()) return;
						try {
							await engine.resolveConflict(mutationId, 'retry-with-server-base');
						} catch (error) {
							failedResolutions.add(mutationId);
							keep.add(recordId);
							logger.warn('Customer conflict retry failed', { context: { error: String(error) } });
							continue;
						}
						await dropUnreadCustomers(storeDB, scopeId, [recordId]);
						listed.delete(recordId);
					}
					if (retry && active()) {
						const gone = [...listed].filter((id) => !keep.has(id));
						await dropUnreadCustomers(storeDB, scopeId, gone);
					}
				}
				const links = customer ? {} : await pendingCustomerLinks(storeDB);
				const pending = new Map<string, string>();
				const leftWhole = new Set<string>();
				const withRows: typeof docs = [];
				const ready = docs.filter((doc) => {
					const data = doc.toJSON();
					const work = unsent.get(data.uuid);
					const values = splitContacts(data.payload, customer).values;
					const held = data.remoteId === null || links[data.uuid]?.scopeId === scopeId;
					if (work && !held) {
						// Unsent keys count as typed unless a conflict document proves they're the store's. Unknown stays.
						const edits = work.rows.map((row) => splitContacts(row.payload, customer).values);
						const store = work.rows.flatMap((row) =>
							row.conflictDocument ? [splitContacts(row.conflictDocument, customer).values] : []
						);
						const copies = [...store, ...edits];
						work.proven = {};
						for (const key of new Set(edits.flatMap(Object.keys))) {
							if (key === 'meta_data') continue;
							if (
								key in values &&
								store.some((copy) => key in copy) &&
								copies.every((copy) => !(key in copy) || deepEqual(copy[key], values[key]))
							) {
								work.proven[key] = values[key];
							} else work.keep.add(key);
						}
					}
					const cleaning = Object.keys(values).length;
					if (!cleaning && !(retry && listed.has(data.uuid))) return false;
					if (held || unexplained(data) || editing.has(data.uuid)) {
						if (cleaning) leftWhole.add(data.uuid);
						pending.set(data.uuid, doc.revision);
						return false;
					}
					if (work) {
						if (cleaning) withRows.push(doc);
						return false;
					}
					return true;
				});
				if (!customer) {
					await match([
						...ready,
						...withRows.filter((doc) => !unsent.get(doc.primary)?.keep.has('billing.email')),
					]);
					await clearRemembered(active);
				}
				let refresh = customer;
				const chunks: (typeof ready)[] = [];
				for (const wasListed of [true, false]) {
					const group = ready.filter((doc) => listed.has(doc.primary) === wasListed);
					for (let i = 0; i < group.length; i += 50) chunks.push(group.slice(i, i + 50));
				}
				if (withRows.length) chunks.push(withRows);
				for (const chunk of chunks) {
					if (!active()) return;
					const wasListed = listed.has(chunk[0].primary);
					const read = new Set<string>();
					if (chunk !== withRows && refresh && (retry || !wasListed)) {
						let deadline: ReturnType<typeof setTimeout> | undefined;
						try {
							const wooIds = chunk.map((doc) => Number(doc.toJSON().remoteId));
							const outcomes = await Promise.race([
								fetchFreshRecords(engine, [{ id: 'withheld:customers', collection: name, wooIds }]),
								new Promise<void>((resolve, reject) => {
									interrupt = resolve;
									deadline = setTimeout(() => reject(new Error('Timed out')), 15000);
								}),
							]);
							const outcome = outcomes && outcomes[0];
							if (outcome && outcome.action === 'fetched') {
								for (const id of outcome.appliedRecordIds ?? []) read.add(id);
								for (const id of outcome.prunedRecordIds ?? []) read.add(id);
							}
						} catch (error) {
							refresh = false;
							if (!warned)
								logger.warn('Customer refresh failed', { context: { error: String(error) } });
							warned = true;
						} finally {
							clearTimeout(deadline);
							interrupt = undefined;
						}
					}
					if (!active()) return;
					if (customer && chunk !== withRows) {
						// Remove successful retries and add failed first reads before deleting any keys.
						const changed = chunk
							.filter((doc) => read.has(String(doc.toJSON().remoteId)) === wasListed)
							.map((doc) => doc.primary);
						if (wasListed) await dropUnreadCustomers(storeDB, scopeId, changed);
						else await addUnreadCustomers(storeDB, scopeId, changed);
					}
					for (const doc of chunk) {
						if (!active()) return;
						const keep = unsent.get(doc.primary)?.keep;
						const before = splitContacts(doc.toJSON().payload, customer, keep).values;
						const latest = doc.getLatest().toJSON();
						if (doc.getLatest().deleted) continue;
						if (!Object.keys(splitContacts(latest.payload, customer, keep).values).length) {
							continue;
						}
						let skipped = false;
						const result = await doc.incrementalModify((data) => {
							const { values, clean } = splitContacts(data.payload, customer, keep);
							skipped =
								editing.has(data.uuid) ||
								unexplained(data) ||
								data.remoteId === null ||
								candidates[name].has(data.uuid) ||
								!deepEqual(before, values);
							return !active() || skipped ? data : { ...data, payload: clean };
						});
						if (skipped) {
							leftWhole.add(doc.primary);
							pending.set(doc.primary, result.revision);
						}
					}
				}
				function cleanRow(data: QueuedMutation) {
					if (leftWhole.has(data.recordId)) return data;
					const proven = unsent.get(data.recordId)?.proven;
					let payload = data.payload;
					if (
						proven &&
						data.operation === 'update' &&
						(data.status ?? 'pending') === 'pending' &&
						(data.attempts ?? 0) === 0 &&
						data.supersededBy === undefined
					) {
						const { values } = splitContacts(payload, customer);
						const keep = new Set(Object.keys(values));
						keep.delete('meta_data');
						for (const key of Object.keys(proven)) {
							if (deepEqual(values[key], proven[key])) keep.delete(key);
						}
						payload = splitContacts(payload, customer, keep).clean;
					}
					const conflictDocument =
						data.conflictDocument && splitContacts(data.conflictDocument, customer).clean;
					if (
						deepEqual(payload, data.payload) &&
						deepEqual(conflictDocument, data.conflictDocument)
					)
						return data;
					return { ...data, payload, ...(conflictDocument && { conflictDocument }) };
				}
				for (const row of queued) {
					if (!active()) return;
					const latest = row.getLatest();
					if (latest.deleted) continue;
					const data = latest.toJSON();
					if (cleanRow(data) === data) continue;
					await latest.incrementalModify((current) =>
						active() && !current._deleted ? cleanRow(current) : current
					);
				}
				if (customer) {
					const unread = await readUnreadCustomers(storeDB, scopeId);
					if (!unread.length) {
						clearInterval(retryTimer);
						retryTimer = undefined;
					} else if (active() && !retryTimer) {
						retryTimer = setInterval(() => recheck(true), CUSTOMER_RETRY_MS);
					}
				}
				if (!active()) return;
				watches[name]?.unsubscribe();
				waiting[name] = pending;
				if ([...editing].some((id) => pending.has(id))) schedule();
				if (pending.size) {
					watches[name] = collection.findByIds([...pending.keys()]).$.subscribe((rows) => {
						for (const [id, revision] of pending)
							if (rows.get(id)?.revision !== revision) return schedule();
					});
					session.add(watches[name]);
				}
			} catch (error) {
				for (const id of ids) candidates[name].add(id);
				throw error;
			} finally {
				starts?.unsubscribe();
			}
		}
	}

	return {
		remember: () =>
			check(async () => {
				if (engine.status().activeScopeId !== scopeId) return;
				const { collections } = (await engine.whenActive()).database;
				// A sent edit can return without the stored billing email.
				const orders = await findAllUncached(collections.orders as RxCollection<Resident>, {
					selector: { 'payload.billing.email': { $exists: true }, remoteId: { $ne: null } },
				});
				await check(async () => {
					await engine.sync('write-drain');
				});
				const queued = await findAllUncached(collections[MUTATION_QUEUE_RXDB_COLLECTION], {
					selector: { collectionName: 'orders', status: { $ne: 'internal' } },
				});
				const unsent = new Set(queued.map((row) => row.recordId));
				const ready = orders.filter(
					(o) => !hasPendingLocalWork(o.getLatest().toJSON()) && !unsent.has(o.uuid)
				);
				await match(ready);
			}),
		start() {
			if (current && !current.closed) return running;
			const session = new Subscription();
			current = session;
			const started = running.then(() => pass(true, session));
			running = started.catch(() => session.unsubscribe());
			return started;
		},
		async stop() {
			current?.unsubscribe();
			clearTimeout(timer);
			interrupt?.();
			await running;
		},
	};
}
