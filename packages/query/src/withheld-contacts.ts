import { deepEqual } from 'rxdb/plugins/utils';
import { skip, Subscription } from 'rxjs';

import type { QueuedMutation } from '@wcpos/sync-core';
import {
	findAllUncached,
	hasPendingLocalWork,
	MUTATION_QUEUE_RXDB_COLLECTION,
	type RxdbSyncEngine,
} from '@wcpos/sync-engine';

import { fetchFreshRecords } from './reads/refresh-demands';
import { customerLinkChanges, pendingCustomerLinks } from './store-local/new-customer-link';

import type { StoreLocalDatabase } from './reads/store-local';
import type { RxCollection } from 'rxdb';

const names = ['customers', 'orders'] as const;
const fields = ['email', 'phone', 'company', 'address_1', 'address_2'];
const addresses = ['billing', 'shipping'];
const indices = ['_billing_address_index', '_shipping_address_index'];
type Payload = Record<string, unknown>;
type Resident = { uuid: string; remoteId: string | null; payload: Payload };

// Keep the comparison and the deletion on exactly the same set of keys.
function splitContacts(payload: Payload, customer: boolean) {
	const clean = { ...payload };
	const values: Payload = {};
	if (customer && 'email' in clean) {
		values.email = clean.email;
		delete clean.email;
	}
	for (const key of addresses) {
		if (!clean[key] || typeof clean[key] !== 'object') continue;
		const address = { ...(clean[key] as Payload) };
		for (const field of fields) {
			if (!(field in address)) continue;
			values[`${key}.${field}`] = address[field];
			delete address[field];
			clean[key] = address;
		}
	}
	if (Array.isArray(clean.meta_data)) {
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
	let interrupt: (() => void) | undefined;
	const candidates = { customers: new Set<string>(), orders: new Set<string>() };
	const waiting = { customers: new Map<string, string>(), orders: new Map<string, string>() };

	async function pass(first: boolean, session: Subscription) {
		const active = () => !session.closed && engine.status().activeScopeId === scopeId;

		function schedule() {
			clearTimeout(timer);
			timer = setTimeout(() => {
				running = running
					.then(() => pass(false, session))
					.catch((error) => {
						logger.warn('Contact recheck failed', { context: { error: String(error) } });
					});
			}, 1000);
		}

		if (!active()) return;
		const { database } = await engine.whenActive();
		if (!active()) return;
		const queue = database.collections[
			MUTATION_QUEUE_RXDB_COLLECTION
		] as RxCollection<QueuedMutation>;
		if (first) {
			session.add(
				queue.$.subscribe(({ documentData: row }) => {
					const name = row.collectionName;
					if (name !== 'customers' && name !== 'orders') return;
					candidates[name].add(row.recordId);
					schedule();
				})
			);
			session.add(customerLinkChanges(storeDB).pipe(skip(1)).subscribe(schedule));
		}
		for (const name of names) {
			const collection = database.collections[name] as RxCollection<Resident>;
			const customer = name === 'customers';
			const ids = [...new Set([...candidates[name], ...waiting[name].keys()])];
			if (!first && !ids.length) continue;
			candidates[name].clear();
			try {
				const paths = addresses.flatMap((key) => fields.map((field) => `${key}.${field}`));
				if (customer) paths.push('email');
				const docs = first
					? await findAllUncached(collection, {
							selector: {
								$or: [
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
				const unsent = new Set(queued.map((row) => row.toJSON().recordId));
				const links = customer ? {} : await pendingCustomerLinks(storeDB);
				const pending = new Map<string, string>();
				const ready = docs.filter((doc) => {
					const data = doc.toJSON();
					if (!Object.keys(splitContacts(data.payload, customer).values).length) return false;
					if (
						hasPendingLocalWork(data) ||
						data.remoteId === null ||
						unsent.has(data.uuid) ||
						links[data.uuid]?.scopeId === scopeId
					) {
						pending.set(data.uuid, doc.revision);
						return false;
					}
					return true;
				});
				let refresh = customer;
				for (let i = 0; i < ready.length; i += 50) {
					if (!active()) return;
					const chunk = ready.slice(i, i + 50);
					if (refresh) {
						let deadline: ReturnType<typeof setTimeout> | undefined;
						try {
							const wooIds = chunk.map((doc) => Number(doc.toJSON().remoteId));
							await Promise.race([
								fetchFreshRecords(engine, [{ id: 'withheld:customers', collection: name, wooIds }]),
								new Promise<void>((resolve, reject) => {
									interrupt = resolve;
									deadline = setTimeout(() => reject(new Error('Timed out')), 15000);
								}),
							]);
						} catch (error) {
							refresh = false;
							logger.warn('Customer refresh failed', { context: { error: String(error) } });
						} finally {
							clearTimeout(deadline);
							interrupt = undefined;
						}
					}
					for (const doc of chunk) {
						if (!active()) return;
						const before = splitContacts(doc.toJSON().payload, customer).values;
						const latest = doc.getLatest().toJSON();
						if (!Object.keys(splitContacts(latest.payload, customer).values).length) continue;
						let skipped = false;
						const result = await doc.incrementalModify((data) => {
							const { values, clean } = splitContacts(data.payload, customer);
							skipped =
								hasPendingLocalWork(data) || data.remoteId === null || !deepEqual(before, values);
							return !active() || skipped ? data : { ...data, payload: clean };
						});
						if (skipped) pending.set(doc.primary, result.revision);
					}
				}
				if (!active()) return;
				watches[name]?.unsubscribe();
				waiting[name] = pending;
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
			}
		}
	}

	return {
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
