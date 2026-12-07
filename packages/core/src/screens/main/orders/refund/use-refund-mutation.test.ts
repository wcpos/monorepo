/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';

import {
	clearStorageDegradation,
	wrappedErrorHandlerStorage,
} from '@wcpos/database/plugins/wrapped-error-handler-storage';

import { isRefundUnconfirmedError, RefundUnconfirmedError } from './refund-failure';
import {
	buildRefundPayload,
	createRefundIdempotencyKey,
	useRefundMutation,
} from './use-refund-mutation';
import { StorageBlockedError } from '../../hooks/use-storage-health';

const mockPost = jest.fn();
const mockEngineRequire = jest.fn();
const mockUseRegisterSession = jest.fn();

beforeEach(() => {
	mockUseRegisterSession.mockReturnValue({ registerId: null, session: null });
});

const makeOrder = (id: number | undefined) => {
	const order = {
		payload: { id },
		getLatest: () => order,
	};
	return order;
};

jest.mock('uuid', () => ({
	v4: jest.fn(() => 'mock-uuid'),
}));

jest.mock('../../hooks/use-rest-http-client', () => ({
	useRestHttpClient: () => ({
		post: mockPost,
	}),
}));

jest.mock('../../../../services/register-session/use-register-status', () => ({
	useRegisterStatus: () => mockUseRegisterSession(),
}));

jest.mock('@wcpos/query', () => ({
	useQueryRuntime: () => ({ engine: { require: mockEngineRequire } }),
}));

const mockRefundError = jest.fn();
const mockRefundWarn = jest.fn();
jest.mock('@wcpos/utils/logger', () => ({
	getErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	getLogger: () => ({
		error: (...args: unknown[]) => mockRefundError(...args),
		warn: (...args: unknown[]) => mockRefundWarn(...args),
		debug: jest.fn(),
	}),
}));

jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));

describe('buildRefundPayload', () => {
	it('P1 maps record only to refund_destination=manual and api_refund=false', () => {
		expect(
			buildRefundPayload({
				amount: '10.00',
				reason: '',
				lineItems: [],
				refundDestination: 'manual',
			})
		).toMatchObject({ refund_destination: 'manual', api_refund: false });
	});

	it('maps explicit cash destination to refund_destination=cash and api_refund=false', () => {
		expect(
			buildRefundPayload({
				amount: '10.00',
				reason: 'Cash drawer',
				lineItems: [],
				refundDestination: 'cash',
			})
		).toEqual({
			amount: '10.00',
			reason: 'Cash drawer',
			refund_destination: 'cash',
			api_refund: false,
		});
	});

	it('maps explicit original_method to refund_destination=original_method and api_refund=true', () => {
		expect(
			buildRefundPayload({
				amount: '12.00',
				reason: 'Original gateway',
				lineItems: [],
				refundDestination: 'original_method',
			})
		).toEqual({
			amount: '12.00',
			reason: 'Original gateway',
			refund_destination: 'original_method',
			api_refund: true,
		});
	});

	it('preserves line item ids for transitional payload compatibility', () => {
		expect(
			buildRefundPayload({
				amount: '12.00',
				reason: 'Partial',
				lineItems: [
					{
						id: 99,
						quantity: 1,
						refund_total: '10.00',
						refund_tax: [{ id: 1, refund_total: '2.00' }],
					},
				],
				refundDestination: 'original_method',
			})
		).toEqual({
			amount: '12.00',
			reason: 'Partial',
			refund_destination: 'original_method',
			api_refund: true,
			line_items: [
				{
					id: 99,
					item_id: 99,
					quantity: 1,
					refund_total: '10.00',
					refund_tax: [{ id: 1, refund_total: '2.00' }],
				},
			],
		});
	});
});

describe('useRefundMutation', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockPost.mockResolvedValue({ status: 201, data: { id: 123 } });
		mockEngineRequire
			.mockReset()
			.mockImplementation(() => ({ ready: Promise.resolve(), release: jest.fn() }));
	});

	// Removing the till stamp loses refund attribution; emitting empty metadata changes the fallback.
	it.each([
		{
			name: 'bound register and open session',
			registerId: 'register-2',
			session: { id: 'session-2', status: 'open' },
			metaData: [
				{ key: '_wcpos_register', value: 'register-2' },
				{ key: '_wcpos_session', value: 'session-2' },
			],
		},
		{
			name: 'bound register and counting session',
			registerId: 'register-2',
			session: { id: 'session-2', status: 'counting' },
			metaData: [
				{ key: '_wcpos_register', value: 'register-2' },
				{ key: '_wcpos_session', value: 'session-2' },
			],
		},
		{
			name: 'no register or session',
			registerId: null,
			session: null,
			metaData: undefined,
		},
		{
			name: 'bound register without a session',
			registerId: 'register-2',
			session: null,
			metaData: [{ key: '_wcpos_register', value: 'register-2' }],
		},
		{
			name: 'empty register and session ids',
			registerId: '',
			session: { id: '', status: 'open' },
			metaData: undefined,
		},
		{
			name: 'session without a register',
			registerId: null,
			session: { id: 'session-2', status: 'open' },
			metaData: [{ key: '_wcpos_session', value: 'session-2' }],
		},
		{
			name: 'closed session awaiting recovery',
			registerId: 'register-2',
			session: { id: 'session-2', status: 'closed' },
			metaData: [{ key: '_wcpos_register', value: 'register-2' }],
		},
	])('posts only known current till metadata: $name', async ({ registerId, session, metaData }) => {
		mockUseRegisterSession.mockReturnValue({ registerId, session });
		const { result } = renderHook(() => useRefundMutation());

		await act(async () => {
			await result.current({
				order: makeOrder(77) as never,
				amount: '10.00',
				reason: 'Counter refund',
				lineItems: [],
				refundDestination: 'cash',
			});
		});

		expect(mockPost).toHaveBeenCalledTimes(1);
		const payload = mockPost.mock.calls[0][1];
		expect(payload).toEqual({
			amount: '10.00',
			reason: 'Counter refund',
			refund_destination: 'cash',
			api_refund: false,
			...(metaData ? { meta_data: metaData } : {}),
		});
		if (!metaData) expect(payload).not.toHaveProperty('meta_data');
	});

	it('posts the stable refund payload with an idempotency header and refreshes the order', async () => {
		const order = makeOrder(77);

		const { result } = renderHook(() => useRefundMutation());

		await act(async () => {
			await result.current({
				order: order as never,
				amount: '10.00',
				reason: 'Counter refund',
				lineItems: [],
				refundDestination: 'cash',
			});
		});

		expect(mockPost).toHaveBeenCalledWith(
			'orders/77/refunds',
			expect.objectContaining({
				amount: '10.00',
				refund_destination: 'cash',
				api_refund: false,
			}),
			expect.objectContaining({
				headers: {
					'X-WCPOS-Idempotency-Key': 'refund-77-mock-uuid',
				},
			})
		);
		expect(mockEngineRequire).toHaveBeenCalledWith({
			id: 'refund:order-refresh:77',
			collection: 'orders',
			kind: 'targeted-records',
			remoteIds: ['77'],
			forceRefresh: true,
		});
		expect(mockEngineRequire.mock.results[0]?.value.release).toHaveBeenCalledTimes(1);
	});

	// Revert the by-parent declaration/await: a successful refund resolves before its record exists.
	it.each([false, true])(
		'awaits the refund record after the parent refresh, rejection %s',
		async (rejectRefresh) => {
			let resolveParent!: () => void;
			let resolveRefund!: () => void;
			let rejectRefund!: (error: Error) => void;
			const parentReady = new Promise<void>((resolve) => {
				resolveParent = resolve;
			});
			const refundReady = new Promise<void>((resolve, reject) => {
				resolveRefund = resolve;
				rejectRefund = reject;
			});
			const releaseParent = jest.fn();
			const releaseRefund = jest.fn();
			mockEngineRequire
				.mockReturnValueOnce({ ready: parentReady, release: releaseParent })
				.mockReturnValueOnce({ ready: refundReady, release: releaseRefund });
			const { result } = renderHook(() => useRefundMutation());
			let finished = false;
			const mutation = result
				.current({
					order: makeOrder(77) as never,
					amount: '10.00',
					reason: 'Counter refund',
					lineItems: [],
					refundDestination: 'cash',
				})
				.then((response) => {
					finished = true;
					return response;
				});
			await act(async () => {});
			expect(mockEngineRequire).toHaveBeenCalledTimes(1);
			await act(async () => resolveParent());
			expect(mockEngineRequire).toHaveBeenNthCalledWith(2, {
				id: 'refund:record-refresh:77',
				kind: 'refunds-by-parent',
				collection: 'refunds',
				parentRemoteId: '77',
				forceRefresh: true,
			});
			expect(releaseParent).toHaveBeenCalledTimes(1);
			expect(finished).toBe(false);
			await act(async () => {
				if (rejectRefresh) rejectRefund(new Error('refund_refresh_failed'));
				else resolveRefund();
				await expect(mutation).resolves.toEqual({ id: 123 });
			});
			expect(releaseRefund).toHaveBeenCalledTimes(1);
			expect(mockPost).toHaveBeenCalledTimes(1);
		}
	);

	// Revert the released-result retry: the mutation finishes before the second fetch.
	it('redeclares a released refund refresh and waits for the fetched record', async () => {
		let finish!: (value: { action: string }) => void;
		const fetched = new Promise((resolve) => {
			finish = resolve;
		});
		const release = jest.fn();
		mockEngineRequire
			.mockReturnValueOnce({ ready: Promise.resolve(), release: jest.fn() })
			.mockReturnValueOnce({ ready: Promise.resolve({ action: 'released' }), release })
			.mockReturnValueOnce({ ready: fetched, release });
		const { result } = renderHook(() => useRefundMutation());
		let finished = false;
		const mutation = result
			.current({
				order: makeOrder(77) as never,
				amount: '10.00',
				reason: '',
				lineItems: [],
				refundDestination: 'cash',
			})
			.then((response) => {
				finished = true;
				return response;
			});
		await act(async () => {});
		expect(mockEngineRequire).toHaveBeenCalledTimes(3);
		expect(mockEngineRequire.mock.calls[2]).toEqual(mockEngineRequire.mock.calls[1]);
		expect(finished).toBe(false);
		expect(release).toHaveBeenCalledTimes(1);
		await act(async () => {
			finish({ action: 'fetched' });
			await expect(mutation).resolves.toEqual({ id: 123 });
		});
		expect(release).toHaveBeenCalledTimes(2);
		expect(mockPost).toHaveBeenCalledTimes(1);
	});

	it('resolves when engine.require itself throws synchronously — the refund already succeeded', async () => {
		const order = makeOrder(78);
		mockEngineRequire.mockImplementationOnce(() => {
			throw new Error('engine_disposed');
		});

		const { result } = renderHook(() => useRefundMutation());

		await act(async () => {
			// The scheduling call can throw before a handle exists (e.g. the engine is
			// mid-dispose on a store switch). Same funds-safety rule as a failed
			// handle.ready: the POST already succeeded, so the mutation must resolve.
			await expect(
				result.current({
					order: order as never,
					amount: '10.00',
					reason: 'Counter refund',
					lineItems: [],
					refundDestination: 'cash',
				})
			).resolves.toEqual({ id: 123 });
		});

		expect(mockPost).toHaveBeenCalledTimes(1);
	});

	it('resolves when the engine refresh fails — the refund already succeeded server-side', async () => {
		const order = makeOrder(77);
		const release = jest.fn();
		mockEngineRequire.mockReturnValueOnce({
			get ready() {
				return Promise.reject(new Error('refresh_failed'));
			},
			release,
		});

		const { result } = renderHook(() => useRefundMutation());

		await act(async () => {
			// Ported guard from the 1.9 lane ('returns a successful refund response
			// even when the local refresh fails'): once the POST succeeds, a refresh
			// failure must NOT reject — the error toast would invite a retry, and a
			// retry mints a fresh idempotency key, i.e. a second refund.
			await expect(
				result.current({
					order: order as never,
					amount: '10.00',
					reason: 'Counter refund',
					lineItems: [],
					refundDestination: 'cash',
				})
			).resolves.toEqual({ id: 123 });
		});

		expect(mockPost).toHaveBeenCalledTimes(1);
		expect(release).toHaveBeenCalledTimes(1);
		// The refund succeeded: an amber row would invite the double-refund retry.
		expect(mockRefundWarn).not.toHaveBeenCalled();
		expect(mockRefundError).not.toHaveBeenCalled();
	});

	it('fails fast when attempting to refund an order without a persisted id', async () => {
		const order = makeOrder(undefined);

		const { result } = renderHook(() => useRefundMutation());

		await expect(
			result.current({
				order: order as never,
				amount: '10.00',
				reason: 'Counter refund',
				lineItems: [],
				refundDestination: 'cash',
			})
		).rejects.toThrow('refund_requires_persisted_order');

		expect(mockPost).not.toHaveBeenCalled();
		expect(mockEngineRequire).not.toHaveBeenCalled();
	});

	// #3380: a 2xx with no created refund in it must never read as "Refund processed".
	describe('when the 2xx answer holds no refund', () => {
		// The degraded-storage describe below has no clearAllMocks; leave it no POST calls.
		afterEach(() => {
			jest.clearAllMocks();
		});

		// Rendered outside act(), as the tests above do, so `result.current` is the hook's callback.
		const renderRefund = () => {
			const { result } = renderHook(() => useRefundMutation());
			return () =>
				result.current({
					order: makeOrder(77) as never,
					amount: '5.00',
					reason: '',
					lineItems: [],
					refundDestination: 'cash',
				});
		};

		it('throws RefundUnconfirmedError for a null body, after both refresh passes ran', async () => {
			mockPost.mockResolvedValue({ status: 200, data: null });
			const refund = renderRefund();

			let thrown: unknown;
			await act(async () => {
				thrown = await refund().catch((error: unknown) => error);
			});

			expect(isRefundUnconfirmedError(thrown)).toBe(true);
			expect(thrown).toBeInstanceOf(RefundUnconfirmedError);
			expect(thrown).toMatchObject({ orderId: 77, response: { status: 200 } });
			// A refund the store did create still shows locally.
			expect(mockEngineRequire.mock.calls.map(([request]) => request.id)).toEqual([
				'refund:order-refresh:77',
				'refund:record-refresh:77',
			]);
			expect(mockPost).toHaveBeenCalledTimes(1);
		});

		it.each([
			['a string body', '<html>ok</html>'],
			['an empty object', {}],
			['an array', [{ id: 5 }]],
			['a zero id', { id: 0 }],
			['a string id', { id: '12' }],
			['a fractional id', { id: 1.5 }],
			['undefined', undefined],
		])('throws for %s and never carries the body', async (_label, data) => {
			mockPost.mockResolvedValue({ status: 200, data });
			const refund = renderRefund();

			let thrown: unknown;
			await act(async () => {
				thrown = await refund().catch((error: unknown) => error);
			});

			expect(thrown).toBeInstanceOf(RefundUnconfirmedError);
			// The order id and the status only: no body on the error.
			expect(Object.keys(thrown as object).sort()).toEqual(['name', 'orderId', 'response']);
			expect((thrown as RefundUnconfirmedError).response).toEqual({ status: 200 });
			expect((thrown as Error).message).not.toContain('html');
		});

		it('resolves a genuine 201 refund with its data, as before', async () => {
			const created = { id: 230987, amount: '5.00' };
			mockPost.mockResolvedValue({ status: 201, data: created });
			const refund = renderRefund();

			await act(async () => {
				await expect(refund()).resolves.toEqual(created);
			});
		});
	});
});

describe('createRefundIdempotencyKey', () => {
	it('builds a deterministic prefix for refund requests', () => {
		expect(createRefundIdempotencyKey(42)).toBe('refund-42-mock-uuid');
	});
});

/**
 * #163 follow-up ruling: refunds are a money path too. Cash handed BACK to a
 * customer with no persistable record is the same hazard as checkout, so the
 * mutation refuses at the last synchronous point before the POST.
 */
describe('useRefundMutation while storage is degraded', () => {
	afterEach(() => {
		clearStorageDegradation();
	});

	it('throws before posting the refund', async () => {
		const instance = {
			schema: { version: 0, type: 'object', properties: {}, primaryKey: 'id' },
			findDocumentsById: jest.fn(),
			bulkWrite: jest
				.fn()
				.mockRejectedValue(
					new Error(
						'could not requestRemote: {"methodName":"bulkWrite","error":{"message":"worker gone"}}'
					)
				),
			query: jest.fn(),
			count: jest.fn(),
			getAttachmentData: jest.fn(),
			getChangedDocumentsSince: jest.fn(),
			changeStream: jest.fn(),
			cleanup: jest.fn(),
			close: jest.fn().mockResolvedValue(undefined),
			remove: jest.fn(),
			collectionName: 'orders',
			databaseName: 'degraded-refund',
			internals: {},
			options: {},
		};
		const wrapped = await wrappedErrorHandlerStorage({
			storage: {
				name: 'mock-storage',
				rxdbVersion: '17.4.0',
				createStorageInstance: jest.fn().mockResolvedValue(instance),
			} as never,
		}).createStorageInstance({ databaseName: 'degraded-refund' } as never);
		await expect(wrapped.bulkWrite([{ document: { id: '1' } }] as never, 'test')).rejects.toThrow();

		const { result } = renderHook(() => useRefundMutation());

		await act(async () => {
			await expect(
				result.current({
					order: makeOrder(42) as never,
					amount: '10.00',
					reason: '',
					lineItems: [],
					refundDestination: 'cash',
				})
			).rejects.toBeInstanceOf(StorageBlockedError);
		});

		expect(mockPost).not.toHaveBeenCalled();
		expect(mockEngineRequire).not.toHaveBeenCalled();
	});
});
