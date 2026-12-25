/** @jest-environment jsdom */
import { of } from 'rxjs';
import { renderHook } from '@testing-library/react';

import type { RxdbSyncEngine } from '@wcpos/sync-engine';
import { observeCatalogByWooIds } from '@wcpos/query';
import { readStoredValueSales } from '@wcpos/query/store-local';

import { waitForCouponReferences } from './coupon-continuation';
import { enterCheckout, leaveCheckout } from '../checkout/checkout-mode';
import { writeOrderChanges } from './write-order-changes';
import {
	acquireReferenceDemandHandle,
	whenReferencesSettled,
} from '../../../../query/coupon-reference-demand';
import {
	useRepairTaxExempt,
	useSetTaxExempt,
	useTaxExemptDeps,
	useWcVersion,
} from './use-tax-exempt';
import { readCatalogTaxStatuses } from '../hooks/use-coupon-context';
import { setTaxExempt } from './tax-exempt';
import { presentActionRefusal } from '../../../../extensions/actions/present';
import { useStoredValueContract } from '../../hooks/use-pos-contract';

import type { CurrentOrderRecord } from '../contexts/current-order/context';

let site: { wc_version?: string } | undefined;
jest.mock('../../../../contexts/app-state', () => ({
	useStoreSession: () => ({ site, storeDB: {} }),
}));
jest.mock('../../hooks/use-pos-contract', () => ({ useStoredValueContract: jest.fn(() => null) }));
jest.mock('@wcpos/query/store-local', () => ({ readStoredValueSales: jest.fn() }));
// The store session's register binding, read at write time.
jest.mock('../../../../services/register/use-register-binding', () => ({
	useBoundRegisterReader: () => () => 'register-1',
}));
const runtime = { engine: {} };
jest.mock('@wcpos/query', () => ({
	OPEN_ORDER_STATUSES: jest.requireActual('@wcpos/query').OPEN_ORDER_STATUSES,
	useQueryRuntime: () => runtime,
	observeCatalogByWooIds: jest.fn(),
	readCoverageGeneration: (_engine: unknown, collection: string) =>
		collection === 'coupons' ? 3 : 7,
	useDocField: (_site: typeof site, read: (value: NonNullable<typeof site>) => unknown) =>
		_site && read(_site),
}));

it('reads the site version, keeps the callback current, and returns empty when absent', () => {
	site = { wc_version: '11.2.1' };
	const { result, rerender } = renderHook(() => useWcVersion());
	const reader = result.current;
	expect(reader()).toBe('11.2.1');
	site = { wc_version: '11.3.0' };
	rerender();
	expect(result.current).toBe(reader);
	expect(reader()).toBe('11.3.0');
	site = undefined;
	rerender();
	expect(reader()).toBe('');
});

jest.mock('../../../../query/coupon-reference-demand', () => ({
	acquireReferenceDemandHandle: jest.fn(),
	whenReferencesSettled: jest.fn(),
}));

it('reference wait aborts at the foreground deadline and resolves false', async () => {
	jest.useFakeTimers();
	try {
		const release = jest.fn();
		jest
			.mocked(acquireReferenceDemandHandle)
			.mockReset()
			.mockReturnValue({ retain: () => release } as never);
		jest
			.mocked(whenReferencesSettled)
			.mockReset()
			.mockImplementationOnce(
				(_coupons, _categories, signal) =>
					new Promise((resolve) => signal.addEventListener('abort', () => resolve(false)))
			);
		const waiting = waitForCouponReferences({} as RxdbSyncEngine);
		jest.advanceTimersByTime(9_999);
		expect(release).not.toHaveBeenCalled();
		jest.advanceTimersByTime(1);
		await expect(waiting).resolves.toBe(false);
		expect(release).toHaveBeenCalledTimes(2);
	} finally {
		jest.useRealTimers();
	}
});

it.each([true, false, 'throw'])('reference wait releases both handles on %s', async (outcome) => {
	const releaseCoupons = jest.fn();
	const releaseCategories = jest.fn();
	const coupons = { retain: () => releaseCoupons };
	const categories = { retain: () => releaseCategories };
	jest
		.mocked(acquireReferenceDemandHandle)
		.mockReset()
		.mockReturnValueOnce(coupons as never)
		.mockReturnValueOnce(categories as never);
	const error = new Error('reference failed');
	jest.mocked(whenReferencesSettled).mockReset();
	if (outcome === 'throw') jest.mocked(whenReferencesSettled).mockRejectedValueOnce(error);
	else jest.mocked(whenReferencesSettled).mockResolvedValueOnce(outcome as boolean);
	const engine = {} as RxdbSyncEngine;
	const waiting = waitForCouponReferences(engine);
	if (outcome === 'throw') await expect(waiting).rejects.toBe(error);
	else await expect(waiting).resolves.toBe(outcome);
	expect(acquireReferenceDemandHandle).toHaveBeenNthCalledWith(1, engine, 'coupons', 3);
	expect(acquireReferenceDemandHandle).toHaveBeenNthCalledWith(2, engine, 'products/categories', 7);
	expect(whenReferencesSettled).toHaveBeenCalledWith(coupons, categories, expect.any(AbortSignal));
	expect(whenReferencesSettled).toHaveBeenCalledTimes(1);
	expect(releaseCoupons).toHaveBeenCalledTimes(1);
	expect(releaseCategories).toHaveBeenCalledTimes(1);
});

const localPatch = jest.fn();
const boundary = jest.fn();
const config = jest.fn();
const owns = jest.fn();
const report = jest.fn();
const ctx = {};
const actor = {};
jest.mock('./tax-exempt', () => ({ setTaxExempt: jest.fn() }));
jest.mock('./use-boundary-commit', () => ({ useBoundaryCommit: () => boundary }));
const systemCommit = jest.fn(async (_input: unknown) => ({ kind: 'closed' as const }));
const userCommit = jest.fn();
// Only the system committer answers: a repair through the cashier's commit fails the assertions.
jest.mock('./use-boundary-committer', () => ({
	useBoundaryCommitter: (source: string) => (source === 'system' ? systemCommit : userCommit),
}));
jest.mock('./write-order-changes', () => ({ writeOrderChanges: jest.fn() }));
jest.mock('../../hooks/mutations/use-local-mutation', () => ({
	useLocalMutation: () => ({ localPatch }),
}));
jest.mock('../hooks/use-cart-config', () => ({ useCartConfigReader: () => config }));
jest.mock('../contexts/order-money-divergence', () => ({ useServerOwnsMoneyReader: () => owns }));
jest.mock('../contexts/order-engine-warnings', () => ({ useReportEngineWarnings: () => report }));
jest.mock('../hooks/use-action-context', () => ({ useActionContext: () => ({ ctx, actor }) }));
jest.mock('../../../../extensions/actions/present', () => ({ presentActionRefusal: jest.fn() }));

it.each(['user', 'repair'] as const)('returns refusal and presents only for %s', async (source) => {
	jest.mocked(presentActionRefusal).mockClear();
	const refusal = { deny: { reasonKey: 'pos_cart.tax_exempt_locked' } };
	jest.mocked(setTaxExempt).mockResolvedValueOnce(refusal);
	const order = { uuid: 'target' } as CurrentOrderRecord;
	const { result } = renderHook(() =>
		source === 'user' ? useSetTaxExempt() : useRepairTaxExempt()
	);
	expect(await result.current(order, true)).toBe(refusal);
	expect(setTaxExempt).toHaveBeenLastCalledWith(
		expect.objectContaining({
			ctx,
			actor,
			localPatch,
			// The repair never completes a sale through the cashier's foreground flow.
			commitAtBoundary: source === 'user' ? boundary : expect.any(Function),
			configForOrder: config,
			serverOwnsMoney: owns,
			reportEngineWarnings: report,
		}),
		order,
		{ exempt: true, source, ...(source === 'repair' && { valid: expect.any(Function) }) }
	);
	if (source === 'user')
		expect(presentActionRefusal).toHaveBeenCalledWith(ctx, refusal, { orderId: 'target' });
	else expect(presentActionRefusal).not.toHaveBeenCalled();
});

it.each([
	[
		'an unsettled stored-value sale refuses the cashier tax-exempt toggle with the still-checking refusal',
		useSetTaxExempt,
	],
	['an unsettled stored-value sale refuses the repair silently', useRepairTaxExempt],
] as const)('%s', async (_title, hook) => {
	jest.mocked(useStoredValueContract).mockReturnValueOnce({ rev: '1', extensions: [] });
	jest.mocked(readStoredValueSales).mockResolvedValueOnce([{ state: 'sent' }] as never);
	jest.mocked(setTaxExempt).mockClear();
	jest.mocked(presentActionRefusal).mockClear();
	const order = {
		uuid: 'target',
		getLatest: () => ({ payload: { status: 'pos-open' } }),
	} as CurrentOrderRecord;
	const { result } = renderHook(hook);
	const refusal = { deny: { reasonKey: 'pos_checkout.stored_value_still_checking' } };
	expect(await result.current(order, true)).toEqual(refusal);
	expect(setTaxExempt).not.toHaveBeenCalled();
	if (hook === useSetTaxExempt)
		expect(presentActionRefusal).toHaveBeenCalledWith(ctx, refusal, { orderId: 'target' });
	else expect(presentActionRefusal).not.toHaveBeenCalled();
});

it('memoizes deps and waits for references using the runtime engine', async () => {
	const continuation = await import('./coupon-continuation');
	const spy = jest.spyOn(continuation, 'waitForCouponReferences').mockResolvedValueOnce(true);
	try {
		const { result, rerender } = renderHook(() => useTaxExemptDeps());
		const deps = result.current;
		rerender();
		expect(result.current).toBe(deps);
		expect(await deps.references()).toBe(true);
		expect(spy).toHaveBeenCalledWith(runtime.engine);
	} finally {
		spy.mockRestore();
	}
});

it('reads coupons with the current declaration for a tax-exempt change', async () => {
	const couponTypes = await import('../../hooks/use-coupon-types');
	const couponContext = await import('../hooks/use-coupon-context');
	const declared = new Set(['acme_credit']);
	const types = jest.spyOn(couponTypes, 'useStoreCalculatedCouponTypes').mockReturnValue(new Set());
	const read = jest.spyOn(couponContext, 'readCouponContext').mockResolvedValue({
		coupons: new Map(),
		productCategories: new Map(),
		unsupportedTypes: new Map(),
		storeCalculated: new Map(),
	});
	try {
		const { result, rerender } = renderHook(() => useTaxExemptDeps());
		types.mockReturnValue(declared);
		rerender();
		await result.current.readCoupons({});
		expect(read).toHaveBeenLastCalledWith(runtime, {
			lineItems: [],
			couponLines: [],
			storeCalculatedTypes: declared,
		});
	} finally {
		types.mockRestore();
		read.mockRestore();
	}
});

it('resolves tax statuses by Woo product/variation ids rather than object identity', async () => {
	jest.mocked(observeCatalogByWooIds).mockReturnValueOnce(
		of({
			available: true,
			products: [
				{ remoteId: '1', payload: { tax_status: 'taxable' } },
				{ remoteId: '2', payload: { tax_status: '' } },
			],
			variations: [
				{ remoteId: '11', payload: { tax_status: 'none' } },
				{ remoteId: '12', payload: { tax_status: '' } },
			],
		}) as never
	);
	const lines = [
		{ product_id: 1, variation_id: 11 },
		{ product_id: 1 },
		{ product_id: 2 },
		{ product_id: 3 },
		// A variation with no status of its own, and one not resident yet, take the parent's.
		{ product_id: 1, variation_id: 12 },
		{ product_id: 1, variation_id: 13 },
	];
	const read = await readCatalogTaxStatuses(runtime.engine as RxdbSyncEngine, lines);
	expect(lines.map(read)).toEqual(['none', 'taxable', undefined, undefined, 'taxable', 'taxable']);
	expect(read({ product_id: 1, variation_id: 11 })).toBe('none');
	expect(observeCatalogByWooIds).toHaveBeenLastCalledWith(runtime.engine, {
		productIds: [1, 1, 2, 3, 1, 1],
		variationIds: [11, undefined, undefined, undefined, 12, 13],
	});
});
it('waits for the engine before reading the catalog', async () => {
	let opened = false;
	const engine = { ready: Promise.resolve().then(() => void (opened = true)) } as RxdbSyncEngine;
	jest.mocked(observeCatalogByWooIds).mockImplementationOnce(() => {
		expect(opened).toBe(true);
		return of({ available: true, products: [], variations: [] }) as never;
	});
	const read = await readCatalogTaxStatuses(engine, [{ product_id: 1 }]);
	expect(opened).toBe(true);
	expect(read({ product_id: 1 })).toBeUndefined();
});
it('returns undefined when catalog is unavailable', async () => {
	jest
		.mocked(observeCatalogByWooIds)
		.mockReturnValueOnce(of({ available: false, products: [], variations: [] }));
	const read = await readCatalogTaxStatuses(runtime.engine as RxdbSyncEngine, [{ product_id: 1 }]);
	expect(read({ product_id: 1 })).toBeUndefined();
});

it.each([false, true])(
	'threads the repair validity, the locks and coupons (override=%s) into its system boundary',
	async (override) => {
		config.mockReturnValue({ dp: 2 });
		const valid = jest.fn(() => true);
		const order = { uuid: 'target' } as CurrentOrderRecord;
		const { result } = renderHook(() => useRepairTaxExempt());
		await result.current(order, true, valid);
		const [deps, , input] = jest.mocked(setTaxExempt).mock.lastCall!;
		expect(input.valid).toBe(valid);
		const queue = {} as Parameters<typeof deps.commitAtBoundary>[1];
		const taxStatusFor = () => 'taxable' as const;
		const context = {
			coupons: new Map(),
			productCategories: new Map(),
			taxStatusFor: () => 'none' as const,
		};
		const coupons = {
			context,
			missing: { deny: { reasonKey: 'missing' } },
			...(override && { taxStatusFor }),
		};
		await deps.commitAtBoundary(order, queue, coupons);
		expect(userCommit).not.toHaveBeenCalled();
		expect(systemCommit).toHaveBeenLastCalledWith({
			order,
			queue,
			write: expect.any(Function),
			coupons: { ...context, taxStatusFor: override ? taxStatusFor : context.taxStatusFor },
			allowed: expect.any(Function),
		});
		const { allowed, write } = systemCommit.mock.lastCall![0] as {
			allowed: (payload: object, ignoreCheckout?: boolean) => boolean;
			write: (changes: unknown) => unknown;
		};
		const payload = { status: 'pos-open' };
		expect(allowed(payload)).toBe(true);
		enterCheckout(order.uuid);
		try {
			expect(allowed(payload)).toBe(false);
			expect(allowed(payload, true)).toBe(true);
		} finally {
			leaveCheckout(order.uuid);
		}
		valid.mockReturnValue(false);
		expect(allowed(payload)).toBe(false);
		expect(allowed(payload, true)).toBe(false);
		const changes = () => ({});
		await write(changes);
		expect(writeOrderChanges).toHaveBeenCalledWith(runtime, {
			document: order,
			changes,
			registerId: 'register-1',
		});
	}
);
