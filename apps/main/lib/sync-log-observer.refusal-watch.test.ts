// jest-expo's winter-runtime global proxies throw "require outside test scope"
// unless the registry is reset at module scope (see sync-log-observer.test.ts).
import type { SyncEvent } from '@wcpos/sync-core';
import type { LogTerminalFields } from '@wcpos/utils/logger';
import type { ErrorCode } from '@wcpos/utils/logger/generated/error-codes.generated';
import { watchRefusal } from '@wcpos/utils/logger/refusal-watch';

import { createSyncLogObserver } from './sync-log-observer';

jest.mock('@wcpos/utils/logger', () => ({
	isVerboseDiagnostics: jest.fn(() => false),
	promoteRecorder: jest.fn(() => Promise.resolve(0)),
}));

jest.resetModules();

/** The drain's dead letter for a delete the store refused (the void's 403). */
const refusedDelete = (recordId: string, fields: Record<string, unknown> = {}): SyncEvent =>
	({
		type: 'push.rejected',
		level: 'warn',
		collection: 'orders',
		fields: {
			op: 'delete',
			recordId,
			mutationId: `delete-${recordId}`,
			status: 403,
			reason: 'woocommerce_rest_cannot_delete',
			...fields,
		},
	}) as SyncEvent;

describe('a refusal its caller watches', () => {
	let rows: {
		level: string;
		message: string;
		context: Record<string, unknown>;
		terminal?: LogTerminalFields;
		code?: ErrorCode;
	}[];
	let observer: ReturnType<typeof createSyncLogObserver>;

	beforeEach(() => {
		rows = [];
		observer = createSyncLogObserver({
			persist: (level, message, context, terminal, _toast, code) =>
				rows.push({ level, message, context, terminal, code }),
			nowMs: () => 2_000,
		});
	});

	it('writes the void’s answered delete refusal as a quiet row with no code', () => {
		const verdict = watchRefusal('orders:o-1');
		observer.observe(refusedDelete('o-1'));
		// Held until the void knows whether the order was cancelled instead.
		expect(rows).toEqual([]);

		verdict(true);

		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			level: 'info',
			code: undefined,
			context: { type: 'push.rejected', op: 'delete', refusalAnswered: true },
			terminal: { operationType: 'sync.record', outcome: 'recovered' },
		});
		expect(rows.some((row) => row.level === 'error' || row.code === 'AUTH201')).toBe(false);
	});

	it('writes the refusal exactly as before when the void could not answer it', () => {
		// Today's row, from the same refusal with nobody watching.
		observer.observe(refusedDelete('o-2'));
		const today = rows.pop();
		expect(today).toMatchObject({ level: 'error', code: 'AUTH201' });

		const verdict = watchRefusal('orders:o-2');
		observer.observe(refusedDelete('o-2'));
		expect(rows).toEqual([]);
		verdict(false);

		expect(rows).toEqual([today]);
	});

	it('still writes an unrelated rejected push at error the moment it arrives', () => {
		const verdict = watchRefusal('orders:o-3');
		// Another record, an update, another reason: none of them is the watched refusal.
		observer.observe(refusedDelete('o-4'));
		observer.observe(
			refusedDelete('o-3', { op: 'update', reason: 'woocommerce_rest_cannot_edit' })
		);
		observer.observe(refusedDelete('o-3', { status: 400, reason: 'woocommerce_rest_invalid_id' }));

		expect(rows.map((row) => [row.context.type, row.level, row.code])).toEqual([
			['push.rejected', 'error', 'AUTH201'],
			['push.rejected', 'error', 'AUTH201'],
			['push.rejected', 'error', 'SYNC201'],
		]);
		verdict(true);
		expect(rows).toHaveLength(3);
	});

	it('writes a refusal that arrives after the watch ended at once, at error', () => {
		watchRefusal('orders:o-5')(true);
		observer.observe(refusedDelete('o-5'));

		expect(rows[0]).toMatchObject({ level: 'error', code: 'AUTH201' });
	});
});
