/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';

import type { EngineEvent } from '@wcpos/sync-engine';
import { createOrderRevisionDoor } from '@wcpos/sync-engine/testing';
import type { EngineRecord } from '@wcpos/query';
import { applyLocalPatch, patchEngineResident } from '@wcpos/query/mutations';
import { withAwaitingCustomer } from '@wcpos/order-math';
import { log } from '@wcpos/utils/logger';

import { useReopenOrder } from './use-reopen-order';

const mockPush = jest.fn();
// Re-open goes through openTill(): a navigate, never a push (a push from the Orders page
// stacked a second POS screen). The refused-reopen toast still pushes the standalone checkout.
const mockNavigate = jest.fn();
const mockCanDismiss = jest.fn(() => false);
const mockDismiss = jest.fn();
// The store session's register binding, read at write time.
jest.mock('../../../services/register/use-register-binding', () => ({
	useBoundRegisterReader: () => () => null,
}));
jest.mock('expo-router', () => ({
	useRouter: () => ({
		push: mockPush,
		navigate: mockNavigate,
		canDismiss: mockCanDismiss,
		dismiss: mockDismiss,
	}),
}));
const mockListeners = new Set<(event: EngineEvent) => void>();
let mockConnectivity: 'online' | 'offline' = 'online';
// A drain that answers the reopen with the server's refusal, as the engine would.
let mockOnDrain: () => void = () => {};
const mockEngine = {
	events: (cb: (event: EngineEvent) => void) => {
		mockListeners.add(cb);
		return () => mockListeners.delete(cb);
	},
	status: () => ({ authRequired: false }),
	statusChanges: (cb: (status: { connectivity: string }) => void) => {
		cb({ connectivity: mockConnectivity });
		return () => {};
	},
	sync: jest.fn(async () => {
		if (mockConnectivity === 'offline') return { status: 'skipped', reason: 'offline' };
		mockOnDrain();
		return { status: 'ran' };
	}),
	// The store's copy of order 42, adopted by a forced targeted refresh.
	require: jest.fn((_request: unknown) => ({
		ready: Promise.resolve({ action: 'fetched', appliedRecordIds: ['42'] }),
		release: () => {},
	})),
};
// The engine's own readopt door over this fake's forced refresh: the proof of adoption is the door's.
Object.assign(mockEngine, {
	orderRevision: createOrderRevisionDoor({
		resolveDatabase: async () => {
			throw new Error('the undo never stamps');
		},
		require: (requirement) => mockEngine.require(requirement) as never,
	}),
});
const emit = (event: EngineEvent) => [...mockListeners].forEach((cb) => cb(event));
jest.mock('@wcpos/query', () => ({
	...jest.requireActual('@wcpos/query'),
	useQueryRuntime: () => ({ engine: mockEngine }),
}));

jest.mock('@wcpos/query/mutations', () => ({
	...jest.requireActual('@wcpos/query/mutations'),
	applyLocalPatch: jest.fn(),
	patchEngineResident: jest.fn(),
}));
jest.mock('../../../contexts/app-state', () => ({
	useAppState: () => ({ store: null }),
	useStoreSession: () => ({
		store: { id: 1 },
		wpCredentials: { id: 7 },
		site: { uuid: 'site-1' },
	}),
}));
jest.mock('../../../contexts/translations', () => ({
	useT: () => (key: string, args?: Record<string, unknown>) =>
		args ? `${key} ${JSON.stringify(args)}` : key,
}));
let mockRegister: unknown = null;
jest.mock('../../../services/register/use-register', () => ({ useRegister: () => mockRegister }));
// Wide unless a test says otherwise: the phone pushes the explicit (tabs) cart (#2374).
let mockPhone = false;
jest.mock('@wcpos/components/lib/device', () => ({ useIsPhone: () => mockPhone }));
jest.mock('../hooks/use-storage-health', () => ({
	useStorageMoneyPathGuard: () => ({ blockIfDegraded: () => false }),
}));

const order = {
	uuid: 'order-1',
	payload: { id: 42, status: 'completed', meta_data: [] },
} as unknown as EngineRecord<'orders'>;

beforeEach(() => {
	jest.clearAllMocks();
	// A once-value a test queued but never consumed must not leak into the next test.
	jest.mocked(applyLocalPatch).mockReset();
	mockCanDismiss.mockReset().mockReturnValue(false);
	mockListeners.clear();
	mockConnectivity = 'online';
	mockOnDrain = () => {};
	mockPhone = false;
	mockRegister = null;
});

const leg = {
	id: 'pay-1',
	method_id: 'stripe_terminal',
	amount: '12.50',
	currency: 'USD',
	status: 'authorized',
};
const legAmount = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(
	12.5
);
const paidOrder = {
	uuid: 'order-1',
	payload: {
		id: 42,
		status: 'completed',
		payment_method: 'stripe_terminal',
		payment_method_title: 'Card reader',
		meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments: [leg] } }],
	},
} as unknown as EngineRecord<'orders'>;
const moneyInMotion = (serverMessage?: string, reason = 'wcpos_money_in_motion'): EngineEvent => ({
	type: 'write-rejected',
	collection: 'orders',
	recordId: 'order-1',
	mutationId: 'm-reopen',
	status: 422,
	reason,
	...(serverMessage ? { serverMessage } : {}),
	data: { status: 422, payment_id: 'pay-1' },
});
const reportedToast = () =>
	jest.mocked(log.debug).mock.calls.find(([message]) => message === 'Reopen refused')?.[1]?.toast;

const captured = { ...leg, status: 'captured' };
const meta_data = [{ key: '_wcpos_payments', value: { schema: 1, payments: [captured] } }];
it.each([
	['refuses a paid sale with the refund toast and writes nothing', false, { meta_data }],
	['refuses a paid sale on a phone too', true, { meta_data }],
	[
		'refuses a sale the store marked paid with no till payment record',
		false,
		{ date_paid_gmt: '2026-11-01T10:00:00' },
	],
] as const)('%s', async (_name, phone, paidFields) => {
	mockPhone = phone;
	mockCanDismiss.mockReturnValue(true);
	const latest = { ...order, payload: { ...order.payload, ...paidFields } };
	const { result } = renderHook(() => useReopenOrder({ ...order, getLatest: () => latest }));
	await act(async () => result.current.reopen());
	expect(log.debug).toHaveBeenCalledWith('Reopen refused: the sale is already paid', {
		showToast: true,
		toast: { title: 'orders.reopen_paid_refund_instead', type: 'warning' },
		context: { orderId: order.uuid },
	});
	expect(applyLocalPatch).not.toHaveBeenCalled();
	expect(mockDismiss).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
	expect(mockPush).not.toHaveBeenCalled();
});

it('re-opens an unpaid on-hold order to the cart', async () => {
	const onHold = { ...order, payload: { ...order.payload, status: 'on-hold' } };
	jest.mocked(applyLocalPatch).mockResolvedValueOnce({ document: onHold } as never);
	const { result } = renderHook(() => useReopenOrder(onHold));
	await act(async () => result.current.reopen());
	expect(applyLocalPatch).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ data: expect.objectContaining({ status: 'pos-open' }) }),
		expect.anything()
	);
	expect(mockNavigate).toHaveBeenCalledWith({
		pathname: '/cart/[...orderId]',
		params: { orderId: [order.uuid] },
	});
});

it('a reopen refused with wcpos_money_in_motion names the leg and offers Cancel payments', async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never);
	mockOnDrain = () => emit(moneyInMotion());
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	await act(async () => result.current.reopen());

	// Never a silent local pos-open: the till stays where it is and says why.
	expect(mockPush).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
	const toast = reportedToast();
	expect(toast).toMatchObject({
		type: 'error',
		title: `orders.reopen_money_in_motion {"method":"Card reader","amount":"${legAmount}"}`,
		action: { label: 'pos_checkout.cancel_payment' },
	});
	toast!.action!.onClick();
	// Standalone: the refused order is not an open cart, so the wide-screen columns cart
	// (which resolves only open orders) could not show its payments.
	expect(mockPush).toHaveBeenCalledWith({
		pathname: '/(app)/(drawer)/(pos)/(modals)/cart/[orderId]/checkout',
		params: { orderId: 'order-1', standalone: '1' },
	});
});

it("prefers the server's own sentence for the leg", async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never);
	mockOnDrain = () => emit(moneyInMotion('Card payment pay-1 is still being captured.'));
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	await act(async () => result.current.reopen());
	expect(reportedToast()).toMatchObject({ title: 'Card payment pay-1 is still being captured.' });
});

it('a reopen refused for another reason says the store refused it and stays put', async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never);
	mockOnDrain = () => emit(moneyInMotion('Not allowed.', 'rest_forbidden'));
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	await act(async () => result.current.reopen());
	expect(mockPush).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
	expect(reportedToast()).toMatchObject({
		title: 'pos_checkout.order_refused',
		text2: 'Not allowed.',
		action: { label: 'pos_checkout.open_store_health' },
	});
});

// The engine refuses a reopen the store settled meanwhile with a bare 409 (no reason, no
// sentence): the store-refused toast, the store's copy re-adopted, and on that paid copy a
// second press meets the paid-sale guard instead of queueing anything.
it('a reopen the store settled meanwhile is refused, re-adopted, and a second press gets the refund toast', async () => {
	const onHold = { ...order, payload: { ...order.payload, status: 'on-hold' } };
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: onHold, mutationId: 'm-reopen' } as never);
	mockOnDrain = () =>
		emit({
			type: 'write-rejected',
			collection: 'orders',
			recordId: 'order-1',
			mutationId: 'm-reopen',
			status: 409,
		} as EngineEvent);
	const { result } = renderHook(() => useReopenOrder(onHold));
	await act(async () => result.current.reopen());
	expect(reportedToast()).toMatchObject({
		title: 'pos_checkout.order_refused',
		text2: 'pos_checkout.order_refused_no_reason',
		action: { label: 'pos_checkout.open_store_health' },
	});
	expect(mockEngine.require).toHaveBeenCalledWith(expect.objectContaining({ readopt: true }));
	expect(patchEngineResident).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();

	const adopted = { ...order, payload: { ...order.payload, date_paid_gmt: '2026-12-23T04:48:30' } };
	const second = renderHook(() => useReopenOrder({ ...onHold, getLatest: () => adopted }));
	await act(async () => second.result.current.reopen());
	expect(log.debug).toHaveBeenCalledWith(
		'Reopen refused: the sale is already paid',
		expect.objectContaining({
			toast: { title: 'orders.reopen_paid_refund_instead', type: 'warning' },
		})
	);
	expect(applyLocalPatch).toHaveBeenCalledTimes(1);
});

it('an offline reopen stays queued and reports the refusal when it drains', async () => {
	mockConnectivity = 'offline';
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never);
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	await act(async () => result.current.reopen());
	// Offline the reopen is queued as before: the cashier goes on to the cart.
	expect(mockNavigate).toHaveBeenCalledWith({
		pathname: '/cart/[...orderId]',
		params: { orderId: ['order-1'] },
	});
	expect(reportedToast()).toBeUndefined();

	await act(async () => emit(moneyInMotion()));
	expect(reportedToast()).toMatchObject({
		title: `orders.reopen_money_in_motion {"method":"Card reader","amount":"${legAmount}"}`,
		action: { label: 'pos_checkout.cancel_payment' },
	});
});

it('a late refusal of an offline-queued reopen undoes it too, even with the cashier in that cart', async () => {
	mockConnectivity = 'offline';
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never);
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	await act(async () => result.current.reopen());
	expect(mockNavigate).toHaveBeenCalledTimes(1);
	expect(mockEngine.require).not.toHaveBeenCalled();

	// The refusal is the store's word: a pos-open left on the resident would get every later
	// write on this cart refused as well.
	await act(async () => emit(moneyInMotion()));
	expect(mockEngine.require).toHaveBeenCalledWith(
		expect.objectContaining({ collection: 'orders', remoteIds: ['42'], readopt: true })
	);
	expect(reportedToast()).toMatchObject({ action: { label: 'pos_checkout.cancel_payment' } });
});

it('a reopen held for sign-in frees the actions and keeps its late refusal', async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never);
	// The store refuses the session, not the reopen: the row stays queued until a sign-in.
	mockOnDrain = () =>
		emit({
			type: 'write-deferred',
			collection: 'orders',
			recordId: 'order-1',
			mutationId: 'm-reopen',
			status: 401,
		});
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	await act(async () => {
		// Never a wait that outlives the verdict: the reopen settles with no sign-in.
		await Promise.race([result.current.reopen(), new Promise((r) => setTimeout(r, 50))]);
	});
	expect(result.current.reopening).toBe(false);
	expect(mockNavigate).toHaveBeenCalledTimes(1);

	await act(async () => emit(moneyInMotion()));
	expect(mockEngine.require).toHaveBeenCalledWith(expect.objectContaining({ readopt: true }));
	expect(reportedToast()).toMatchObject({ action: { label: 'pos_checkout.cancel_payment' } });
});

it('does not navigate when the local write resolves undefined', async () => {
	jest.mocked(applyLocalPatch).mockResolvedValueOnce(undefined as never);
	const { result } = renderHook(() => useReopenOrder(order));
	await act(async () => result.current.reopen());
	expect(mockPush).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
});

it('keeps the local mutation failure toast and does not navigate', async () => {
	jest.mocked(applyLocalPatch).mockRejectedValueOnce(new Error('write failed'));
	const { result } = renderHook(() => useReopenOrder(order));
	await act(async () => result.current.reopen());
	expect(log.error).toHaveBeenCalledWith(
		'Local mutation failed',
		expect.objectContaining({ showToast: true })
	);
	expect(mockPush).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
});

it('navigates to the order cart after a successful local write', async () => {
	jest.mocked(applyLocalPatch).mockResolvedValueOnce({ document: order } as never);
	const { result } = renderHook(() => useReopenOrder(order));
	await act(async () => result.current.reopen());
	expect(mockNavigate).toHaveBeenCalledWith({
		pathname: '/cart/[...orderId]',
		params: { orderId: ['order-1'] },
	});
});

it('dismisses the order modal before navigating after a successful reopen', async () => {
	mockCanDismiss.mockReturnValue(true);
	jest.mocked(applyLocalPatch).mockResolvedValueOnce({ document: order } as never);
	const { result } = renderHook(() => useReopenOrder(order));
	await act(async () => result.current.reopen());
	expect(mockDismiss).toHaveBeenCalledTimes(1);
	expect(mockDismiss.mock.invocationCallOrder[0]).toBeLessThan(
		mockNavigate.mock.invocationCallOrder[0]
	);
	expect(mockNavigate).toHaveBeenCalledWith({
		pathname: '/cart/[...orderId]',
		params: { orderId: ['order-1'] },
	});
});

it('navigates without dismissing after a successful reopen from the list', async () => {
	jest.mocked(applyLocalPatch).mockResolvedValueOnce({ document: order } as never);
	const { result } = renderHook(() => useReopenOrder(order));
	await act(async () => result.current.reopen());
	expect(mockDismiss).not.toHaveBeenCalled();
	expect(mockNavigate).toHaveBeenCalledWith({
		pathname: '/cart/[...orderId]',
		params: { orderId: ['order-1'] },
	});
});

it('does not dismiss or navigate when the local write resolves undefined inside the modal', async () => {
	mockCanDismiss.mockReturnValue(true);
	jest.mocked(applyLocalPatch).mockResolvedValueOnce(undefined as never);
	const { result } = renderHook(() => useReopenOrder(order));
	await act(async () => result.current.reopen());
	expect(mockDismiss).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
});

it("on a phone, navigates to the order cart in the phone's tabs", async () => {
	mockPhone = true;
	jest.mocked(applyLocalPatch).mockResolvedValueOnce({ document: order } as never);
	const { result } = renderHook(() => useReopenOrder(order));
	await act(async () => result.current.reopen());
	expect(mockNavigate).toHaveBeenCalledTimes(1);
	expect(mockNavigate).toHaveBeenCalledWith({
		pathname: '/(app)/(drawer)/(pos)/(tabs)/cart/[...orderId]',
		params: { orderId: ['order-1'] },
	});
});

it('a second press while the reopen awaits the store is ignored and never bypasses the refusal', async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never)
		// The resident already reads pos-open: a second write would queue nothing.
		.mockResolvedValueOnce({ document: paidOrder } as never);
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	let first!: Promise<unknown>;
	await act(async () => {
		first = Promise.resolve(result.current.reopen());
	});
	expect(result.current.reopening).toBe(true);
	await act(async () => result.current.reopen());
	expect(mockPush).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
	expect(applyLocalPatch).toHaveBeenCalledTimes(1);

	await act(async () => {
		emit(moneyInMotion());
		await first;
	});
	expect(result.current.reopening).toBe(false);
	expect(mockPush).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
	expect(reportedToast()).toMatchObject({ action: { label: 'pos_checkout.cancel_payment' } });
});

// The resident as the optimistic reopen left it: pos-open, until the refusal is undone.
const reopenedPaidOrder = {
	...paidOrder,
	getLatest: () => ({ payload: { ...paidOrder.payload, status: 'pos-open' } }),
} as unknown as EngineRecord<'orders'>;

it("a refused reopen re-adopts the store's copy of the order", async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: reopenedPaidOrder, mutationId: 'm-reopen' } as never);
	mockOnDrain = () => emit(moneyInMotion());
	const { result } = renderHook(() => useReopenOrder(reopenedPaidOrder));
	await act(async () => result.current.reopen());
	// Orders never auto-revert: the optimistic pos-open is replaced by the store's document,
	// adopted even under an equal stamp because the store's copy did not change.
	expect(mockEngine.require).toHaveBeenCalledWith(
		expect.objectContaining({
			collection: 'orders',
			kind: 'targeted-records',
			remoteIds: ['42'],
			forceRefresh: true,
			readopt: true,
		})
	);
	expect(patchEngineResident).not.toHaveBeenCalled();
	expect(reportedToast()).toMatchObject({ action: { label: 'pos_checkout.cancel_payment' } });
});

it('a permission-refused reopen titles the toast with the permission message and still undoes', async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: reopenedPaidOrder, mutationId: 'm-reopen' } as never);
	mockOnDrain = () =>
		emit({
			type: 'write-rejected',
			collection: 'orders',
			recordId: 'order-1',
			mutationId: 'm-reopen',
			status: 403,
			reason: 'wcpos_reopen_not_permitted',
			serverMessage: 'You are not allowed to reopen orders.',
		});
	const { result } = renderHook(() => useReopenOrder(reopenedPaidOrder));
	await act(async () => result.current.reopen());
	expect(reportedToast()).toEqual({ title: 'permissions.refused_reopen', type: 'error' });
	expect(mockPush).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
	// The optimistic pos-open is undone exactly as for any other refusal.
	expect(mockEngine.require).toHaveBeenCalledWith(
		expect.objectContaining({ collection: 'orders', remoteIds: ['42'], readopt: true })
	);
});

it('a refused reopen whose store copy cannot be fetched puts the order back as it was before the reopen', async () => {
	const payments = paidOrder.payload.meta_data![0];
	// Taken by cashier 3 at till A; the reopen stamps cashier 7 and store 1 over that.
	const before = [
		{ key: '_pos_user', value: '3' },
		{ key: '_wcpos_till', value: 'till-a' },
	];
	const stampedByReopen = [
		{ key: '_pos_user', value: '7' },
		{ key: '_wcpos_till', value: 'till-a' },
		{ key: '_pos_store', value: '1' },
	];
	// Written while the refusal was pending: stays.
	const meanwhile = { key: '_wcpos_tender_note', value: 'kept' };
	const takenOrder = {
		...paidOrder,
		payload: { ...paidOrder.payload, meta_data: [payments, ...before] },
		getLatest: () => ({
			payload: {
				...paidOrder.payload,
				status: 'pos-open',
				meta_data: [payments, ...stampedByReopen, meanwhile],
			},
		}),
	} as unknown as EngineRecord<'orders'>;
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: takenOrder, mutationId: 'm-reopen' } as never);
	mockEngine.require.mockImplementationOnce(() => ({
		ready: Promise.reject(new Error('offline')),
		release: () => {},
	}));
	mockOnDrain = () => emit(moneyInMotion());
	const { result } = renderHook(() => useReopenOrder(takenOrder));
	await act(async () => result.current.reopen());
	expect(patchEngineResident).toHaveBeenCalledWith(
		expect.objectContaining({
			collection: 'orders',
			recordId: 'order-1',
			changes: { status: 'completed', meta_data: [payments, meanwhile, ...before] },
		})
	);
	expect(mockPush).not.toHaveBeenCalled();
	expect(mockNavigate).not.toHaveBeenCalled();
});

it('a refusal that names an attempt resolves it through the awaiting-customer stamp', async () => {
	const invoicedOrder = {
		uuid: 'order-1',
		payload: {
			id: 42,
			status: 'pending',
			payment_method: 'wcpos_email_invoice',
			payment_method_title: 'Email invoice',
			meta_data: withAwaitingCustomer([], {
				method_id: 'wcpos_email_invoice',
				destination: 'buyer@example.com',
				attempt_id: 'attempt-7',
				sent_at_gmt: '2026-10-08T10:00:00.000Z',
				cashier_id: 7,
			}),
		},
	} as unknown as EngineRecord<'orders'>;
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: invoicedOrder, mutationId: 'm-reopen' } as never);
	mockOnDrain = () =>
		emit({ ...moneyInMotion(), data: { status: 422, attempt_id: 'attempt-7' } } as EngineEvent);
	const { result } = renderHook(() => useReopenOrder(invoicedOrder));
	await act(async () => result.current.reopen());
	expect(reportedToast()).toMatchObject({
		title: 'orders.reopen_money_in_motion_attempt {"method":"Email invoice"}',
		action: { label: 'pos_checkout.cancel_payment' },
	});
});

it('an attempt the order does not hold falls back to the unnamed copy', async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never);
	mockOnDrain = () =>
		emit({ ...moneyInMotion(), data: { status: 422, attempt_id: 'attempt-x' } } as EngineEvent);
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	await act(async () => result.current.reopen());
	expect(reportedToast()).toMatchObject({ title: 'orders.reopen_money_in_motion_unknown' });
});

it('queues the reopen as an explicit write, which the open-cart hold never holds', async () => {
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: paidOrder, mutationId: 'm-reopen' } as never);
	mockOnDrain = () =>
		emit({
			type: 'write-acknowledged',
			collection: 'orders',
			recordId: 'order-1',
			mutationId: 'm-reopen',
		} as EngineEvent);
	const { result } = renderHook(() => useReopenOrder(paidOrder));
	await act(async () => result.current.reopen());
	// The optimistic pos-open makes the order an open cart: a non-explicit row would be held
	// by the drain and the awaited verdict would never come.
	expect(applyLocalPatch).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({ data: expect.objectContaining({ status: 'pos-open' }) }),
		expect.objectContaining({ explicit: true })
	);
	expect(mockNavigate).toHaveBeenCalledWith({
		pathname: '/cart/[...orderId]',
		params: { orderId: ['order-1'] },
	});
});

it("stamps this store's bound register, not the site pointer another store left behind (#3358)", async () => {
	// Store 1 is bound to register A; a visit to store 2 moved the site pointer to B.
	mockRegister = {
		id: 'till',
		sites: {
			'site-1': {
				register_id: 'register-b',
				register_name: 'B',
				register_store_id: 2,
				bindings: { '1': { register_id: 'register-a', register_name: 'A' } },
			},
		},
	};
	jest
		.mocked(applyLocalPatch)
		.mockResolvedValueOnce({ document: order, mutationId: 'm-reopen' } as never);
	mockOnDrain = () =>
		emit({
			type: 'write-acknowledged',
			collection: 'orders',
			recordId: 'order-1',
			mutationId: 'm-reopen',
		} as EngineEvent);
	const { result } = renderHook(() => useReopenOrder(order));
	await act(async () => result.current.reopen());
	expect(applyLocalPatch).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			data: expect.objectContaining({
				meta_data: expect.arrayContaining([{ key: '_wcpos_register', value: 'register-a' }]),
			}),
		}),
		expect.anything()
	);
});
