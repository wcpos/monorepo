import type { useQueryRuntime } from '@wcpos/query';
import {
	applyLocalPatch,
	type PayloadChanges,
	ResidentWriteError,
	type WriteTarget,
} from '@wcpos/query/mutations';
export { findEngineResident } from '@wcpos/query/mutations';

/**
 * The order-only resolver write: the changes are resolved against the resident inside the door.
 * `registerId` is the store session's binding, which the write stamps on an order without one.
 */
export async function writeOrderChanges<TDocument extends WriteTarget>(
	manager: ReturnType<typeof useQueryRuntime>,
	{
		registerId,
		...input
	}: { document: TDocument; changes: PayloadChanges; registerId: string | null }
) {
	try {
		return await applyLocalPatch(manager, input, {
			collectionName: 'orders',
			registerId: registerId ?? undefined,
		});
	} catch (error) {
		throw error instanceof ResidentWriteError ? error.cause : error;
	}
}
