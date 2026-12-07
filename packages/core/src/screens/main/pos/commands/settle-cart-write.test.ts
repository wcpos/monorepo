/** @jest-environment jsdom */
import {
	calculateCartLine,
	type CartConfig,
	type CouponInput,
	createCartConfig,
	settleAggregate,
	snapshotFromOrderJSON,
} from '@wcpos/order-math';
import { toOrderWirePayload } from '@wcpos/sync-core';

import { config, resolveCartWrite } from '../../../../../jest/cart-write';
import { compareOrderMoney } from '../../../../../../sync-engine/src/write-path/order-money-divergence';
import { cartConfigForOrder, type OrderPayload } from './cart-config-for-order';
import { retaxForCustomerWrite } from './retax-for-customer-write';
import { type BoundaryCommit, type CartWriteCoupons, settleCartWrite } from './settle-cart-write';
import {
	markStoredValuePaying,
	STORED_VALUE_CHECKING,
	STORED_VALUE_LOCKED,
} from '../checkout/payments/stored-value/order-stored-value';

import type { CurrentOrderRecord } from '../contexts/current-order';
import type { OrderMutationContext } from '../hooks/order-mutation-queue';

const line = {
	product_id: 1,
	subtotal: '10',
	total: '8',
};
const payload = { status: 'pos-open', line_items: [line], billing: { country: 'AU' }, total: '99' };
const record = (value = payload) =>
	({
		uuid: 'target',
		payload: { ...value },
		getLatest() {
			return this;
		},
	}) as unknown as CurrentOrderRecord;

it('C3 settles a cashier quantity change on a refunded open order', async () => {
	const rate = { id: 1, rate: '20', class: 'standard', country: 'AU' };
	const taxable = createCartConfig({ ...config, rates: [rate], allRates: [rate], calcTaxes: true });
	const product = {
		product_id: 1,
		quantity: 1,
		meta_data: [
			{ key: '_woocommerce_pos_data', value: JSON.stringify({ price: 10, tax_status: 'taxable' }) },
		],
	};
	const priced = (quantity: number) =>
		calculateCartLine({ kind: 'line_item', line: product, changes: { quantity } }, taxable).line;
	const document = record();
	Object.assign(document.payload, {
		refunds: [{ id: 7 }],
		meta_data: [{ key: '_woocommerce_pos_tax_based_on', value: 'billing' }],
		total: '12',
		total_tax: '2',
		line_items: [priced(1)],
	});
	const patch = jest.fn();
	await settleCartWrite(
		{ document, data: { line_items: [priced(2)] } },
		{
			localPatch: resolveCartWrite(patch),
			configForOrder: () => taxable,
			serverOwnsMoney: () => false,
		}
	);
	expect(patch.mock.lastCall![0].data).toMatchObject({
		total: '24',
		total_tax: '4',
		line_items: [{ quantity: 2, total_tax: '4', taxes: [{ id: 1, total: '4.000000' }] }],
	});
});

it('settles the latest post-intent payload in one write, without changing outbound intent', async () => {
	const latest = record();
	const stale = { getLatest: () => latest } as CurrentOrderRecord;
	const localPatch = jest.fn().mockResolvedValue('written');
	const configForOrder = jest.fn(() => config);
	const data = { billing: { country: 'NZ' }, line_items: [{ ...line, total: '6' }] };
	await settleCartWrite(
		{ document: stale, data },
		{ localPatch: resolveCartWrite(localPatch), configForOrder, serverOwnsMoney: () => false }
	);
	expect(configForOrder).toHaveBeenCalledWith({ ...payload, ...data });
	expect(localPatch).toHaveBeenCalledTimes(1);
	const patch = localPatch.mock.calls[0][0].data;
	expect(patch).toEqual({
		...data,
		total: '6',
		total_tax: '0',
		discount_total: '4',
		discount_tax: '0',
		shipping_total: '0',
		shipping_tax: '0',
		cart_tax: '0',
		tax_lines: [],
	});
	expect(toOrderWirePayload(patch)).toEqual(data);
	expect(
		compareOrderMoney({
			pushed: toOrderWirePayload(patch),
			acked: { ...patch, total: '100' },
		})
	).toBeNull();
	expect(settleAggregate(snapshotFromOrderJSON({ ...payload, ...patch }), config).changed).toBe(
		false
	);
});

it.each(['hint', 'memory'])(
	'keeps server money owned through %s while writing intent',
	async (source) => {
		const order = record();
		if (source === 'hint')
			order.payload.meta_data = [{ key: '_wcpos_money_owner_hint', value: 'server' }];
		const localPatch = jest.fn();
		const data = { line_items: [line] };
		await settleCartWrite(
			{ document: order, data },
			{
				localPatch: resolveCartWrite(localPatch),
				configForOrder: () => config,
				serverOwnsMoney: (uuid: string) => source === 'memory' && uuid === 'target',
			}
		);
		expect(localPatch).toHaveBeenCalledWith({ document: order, data });
	}
);

it.each(['_wcpos_money_owner_hint'])('preserves ownership against stale meta (%s)', async (key) => {
	const order = record();
	const owner = { id: 42, key, value: 'server' };
	order.payload.meta_data = [owner];
	const data = { line_items: [line], meta_data: [{ key: '_wcpos_cart', value: 'restarted' }] };
	const localPatch = jest.fn();
	await settleCartWrite(
		{ document: order, data },
		{
			localPatch: resolveCartWrite(localPatch),
			configForOrder: () => config,
			serverOwnsMoney: () => false,
		}
	);
	expect(localPatch).toHaveBeenCalledWith({
		document: order,
		data: { ...data, meta_data: [...data.meta_data, owner] },
	});
});

it('writes only intent when persisted money already matches', async () => {
	const settled = settleAggregate(snapshotFromOrderJSON(payload), config).patch;
	const order = record({ ...payload, ...settled });
	const localPatch = jest.fn();
	const data = { billing: undefined };
	const configForOrder = jest.fn(() => config);
	await settleCartWrite(
		{ document: order, data },
		{ localPatch: resolveCartWrite(localPatch), configForOrder, serverOwnsMoney: () => false }
	);
	expect(localPatch).toHaveBeenCalledWith({ document: order, data });
	expect(configForOrder).toHaveBeenCalledWith(
		expect.objectContaining({ billing: payload.billing })
	);
});

it.each(['remove', 'reduce'])('%s routes only a covered balance to commit', async (operation) => {
	const order = record();
	order.payload.line_items = [
		{ ...line, total: '3' },
		{ ...line, total: '9', quantity: 3 },
	];
	order.payload.status = 'pos-partial';
	order.payload.meta_data = [
		{
			key: '_wcpos_payments',
			value: {
				schema: 1,
				payments: [{ id: 'leg', status: 'captured', amount: '4', refunded_amount: '0' }],
			},
		},
	];
	const queue = {
		dispatchToken: {},
	} as import('../hooks/order-mutation-queue').OrderMutationContext;
	const data = {
		line_items:
			operation === 'remove'
				? order.payload.line_items.slice(0, 1)
				: [
						{ ...line, total: '3' },
						{ ...line, quantity: 1, total: '3' },
					],
	};
	const localPatch = jest.fn(async ({ data: changes }) => {
		Object.assign(order.payload, changes);
		return order;
	});
	const commitAtBoundary = jest.fn(async () => {
		expect(localPatch).toHaveBeenCalledTimes(1);
		expect(order.payload.line_items).toEqual(data.line_items);
		expect(order.payload.total).toBe('99');
		return { kind: 'closed' as const };
	});
	await settleCartWrite(
		{ document: order, data, queue },
		{
			localPatch: resolveCartWrite(localPatch),
			configForOrder: () => config,
			serverOwnsMoney: () => false,
			commitAtBoundary,
		}
	);
	if (operation === 'remove') {
		expect(localPatch).toHaveBeenCalledWith({ document: order, data });
		expect(commitAtBoundary).toHaveBeenCalledWith(order, queue, undefined);
	} else {
		expect(order.payload.total).toBe('6');
		expect(commitAtBoundary).not.toHaveBeenCalled();
	}
});

it('resolves data against each resident payload and propagates a resolver refusal', async () => {
	const order = record();
	const refusal = { deny: { reasonKey: 'caller_locked' } };
	const data = jest.fn((current) =>
		current.status === 'completed' ? refusal : { total: current.total }
	);
	const localPatch = jest.fn(({ changes }) => {
		expect(changes(order.payload)).toMatchObject({ total: '8' });
		expect(changes({ ...order.payload, status: 'completed' })).toEqual({});
		return Promise.resolve(order);
	});
	const commitAtBoundary = jest.fn();
	expect(
		await settleCartWrite(
			{ document: order, data, queue: {} as never },
			{
				localPatch,
				commitAtBoundary,
				configForOrder: () => config,
				serverOwnsMoney: () => false,
			}
		)
	).toEqual(refusal);
	expect(data).toHaveBeenCalledTimes(2);
	expect(commitAtBoundary).not.toHaveBeenCalled();
});

it.each([true, false])(
	'settles supplied coupons atomically or refuses a missing coupon, available=%s',
	async (available) => {
		const order = record();
		order.payload.coupon_lines = [{ code: 'ten' }];
		const coupons = {
			coupons: new Map(
				available ? [['ten', { code: 'ten', discount_type: 'percent' as const, amount: '10' }]] : []
			),
			productCategories: new Map(),
		};
		const writes: object[] = [];
		const result = await settleCartWrite(
			{
				document: order,
				data: () => ({ billing: { country: 'NZ' } }),
				coupons: {
					context: coupons,
					missing: { deny: { reasonKey: 'caller_missing' } },
					boundary: { deny: { reasonKey: 'caller_locked' } },
				},
				queue: {} as never,
			},
			{
				localPatch: ({ changes }) => {
					writes.push(changes(order.payload));
					return Promise.resolve(order);
				},
				commitAtBoundary: jest.fn(),
				configForOrder: () => config,
				serverOwnsMoney: () => false,
			}
		);
		if (available) {
			expect(writes).toEqual([
				expect.objectContaining({
					billing: { country: 'NZ' },
					// 10 less 10% of 10 = 9, untaxed.
					total: '9',
					total_tax: '0',
					discount_total: '1',
					coupon_lines: [
						expect.objectContaining({ code: 'ten', discount: '1', discount_tax: '0' }),
					],
				}),
			]);
			expect(result).toBe(order);
		} else {
			expect(writes).toEqual([{}]);
			expect(result).toEqual({ deny: { reasonKey: 'caller_missing' } });
		}
	}
);

it('T6.13 an owned declared-credit order writes a coupon removal and a line edit as intent only', async () => {
	const document = record();
	document.payload.coupon_lines = [{ id: 9, code: 'credit', discount: '5', discount_tax: '0' }];
	const coupons: CartWriteCoupons = {
		context: {
			coupons: new Map([['credit', { code: 'credit', discount_type: 'fixed_cart', amount: '0' }]]),
			productCategories: new Map(),
		},
		missing: { deny: { reasonKey: 'caller_missing' } },
	};
	const intents = [
		{ coupon_lines: [{ id: 9, code: null }] },
		{ line_items: [{ ...line, quantity: 2 }] },
	];
	const writes: object[] = [];
	for (const data of intents) {
		await settleCartWrite(
			{ document, data, coupons, queue: {} as OrderMutationContext },
			{
				localPatch: ({ changes }) => writes.push(changes(document.payload)),
				configForOrder: () => config,
				serverOwnsMoney: () => true,
				commitAtBoundary: jest.fn(),
			}
		);
	}
	expect(writes).toStrictEqual(intents);
});

describe('a coupon write settles the total it priced', () => {
	const percent = { code: 'ten', discount_type: 'percent' as const, amount: '10' };
	const context = (...coupons: CouponInput[]) => ({
		coupons: new Map(coupons.map((coupon) => [coupon.code, coupon])),
		productCategories: new Map(),
	});
	const captured = (amount: string) => [
		{
			key: '_wcpos_payments',
			value: {
				schema: 1,
				payments: [{ id: 'leg', status: 'captured', amount, refunded_amount: '0' }],
			},
		},
	];
	async function write(
		order: CurrentOrderRecord,
		coupons: CartWriteCoupons,
		configForOrder: () => CartConfig = () => config
	) {
		const writes: Record<string, unknown>[] = [];
		const queue = { dispatchToken: {} } as OrderMutationContext;
		const commitAtBoundary = jest.fn<ReturnType<BoundaryCommit>, Parameters<BoundaryCommit>>(
			async () => ({ kind: 'closed' })
		);
		const codes = [...coupons.context.coupons.keys()].map((code) => ({ code }));
		const result = await settleCartWrite(
			{ document: order, data: () => ({ coupon_lines: codes }), coupons, queue },
			{
				localPatch: ({ changes }) => {
					writes.push(changes(order.payload));
					return Promise.resolve(order);
				},
				commitAtBoundary,
				configForOrder,
				serverOwnsMoney: () => false,
			}
		);
		return { writes, result, commitAtBoundary, queue };
	}
	const missing = { deny: { reasonKey: 'caller_missing' } };

	it('settles an inclusive taxed line with a percent coupon in one write', async () => {
		const rate = {
			id: 1,
			rate: '10',
			compound: false,
			order: 1,
			class: 'standard',
			shipping: true,
		};
		const inclusive = createCartConfig({
			...config,
			rates: [rate],
			allRates: [rate],
			calcTaxes: true,
			pricesIncludeTax: true,
			taxClassSlugs: ['standard'],
		});
		const order = record({
			...payload,
			prices_include_tax: true,
			line_items: [
				{
					product_id: 1,
					quantity: 1,
					tax_class: '',
					subtotal: '10',
					subtotal_tax: '1',
					total: '10',
					total_tax: '1',
					taxes: [{ id: 1, subtotal: '1', total: '1' }],
					meta_data: [
						{ key: '_woocommerce_pos_data', value: { price: 11, tax_status: 'taxable' } },
					],
				},
			],
		} as never);
		const { writes } = await write(
			order,
			{ context: context(percent), taxStatusFor: () => 'taxable', missing },
			() => inclusive
		);
		// 11 inclusive (10 + 1 tax); 10% off inclusive = 1.10, of which 1 ex tax and 0.10 tax.
		// Total 11 - 1.10 = 9.90, its tax 1 - 0.10 = 0.90.
		expect(writes).toEqual([
			expect.objectContaining({
				total: '9.9',
				total_tax: '0.9',
				discount_total: '1',
				discount_tax: '0.1',
				coupon_lines: [
					expect.objectContaining({ code: 'ten', discount: '1', discount_tax: '0.1' }),
				],
			}),
		]);
	});

	it('settles a percent and a fixed_cart coupon together in one write', async () => {
		const order = record({
			...payload,
			line_items: [{ product_id: 1, subtotal: '20', total: '20' }],
		});
		const fixed = { code: 'two', discount_type: 'fixed_cart' as const, amount: '2' };
		const { writes } = await write(order, { context: context(percent, fixed), missing });
		// 10% of 20 = 2 and a fixed 2: 20 - 2 - 2 = 16, discount 4.
		expect(writes).toEqual([
			expect.objectContaining({
				total: '16',
				total_tax: '0',
				discount_total: '4',
				coupon_lines: [
					expect.objectContaining({ code: 'ten', discount: '2' }),
					expect.objectContaining({ code: 'two', discount: '2' }),
				],
			}),
		]);
	});

	it('settles a part-paid order the coupon leaves above its paid balance in one write', async () => {
		const order = record({
			...payload,
			status: 'pos-partial',
			meta_data: captured('4'),
		} as never);
		const { writes, commitAtBoundary } = await write(order, { context: context(percent), missing });
		// 10 less 10% = 9, above the 4 paid: an ordinary patch.
		expect(writes).toEqual([
			expect.objectContaining({ total: '9', total_tax: '0', discount_total: '1' }),
		]);
		expect(commitAtBoundary).not.toHaveBeenCalled();
	});

	it.each([
		['at', '9'],
		['below', '10'],
	])(
		'hands a part-paid order the coupon takes %s its paid balance to the boundary commit with its coupons',
		async (_where, paid) => {
			const order = record({
				...payload,
				status: 'pos-partial',
				meta_data: captured(paid),
			} as never);
			const coupons = { context: context(percent), missing };
			const { writes, commitAtBoundary, queue } = await write(order, coupons);
			// 10 less 10% = 9, at or below the paid balance: the lines land, the total waits.
			expect(writes).toHaveLength(1);
			expect(writes[0]).toMatchObject({ coupon_lines: [{ code: 'ten' }] });
			for (const key of ['total', 'total_tax', 'discount_total', 'discount_tax'])
				expect(writes[0]).not.toHaveProperty(key);
			expect(commitAtBoundary).toHaveBeenCalledTimes(1);
			expect(commitAtBoundary).toHaveBeenCalledWith(order, queue, coupons);
			expect(commitAtBoundary.mock.calls[0][2]?.context).toBe(coupons.context);
		}
	);
});

it('a pos-partial order re-taxes its lines on a customer write (#1875)', async () => {
	const rates = [
		{ id: 1, country: 'AU', rate: '10', class: 'standard', shipping: true, priority: 1 },
		{ id: 2, country: 'NZ', rate: '15', class: 'standard', shipping: true, priority: 1 },
	];
	const configForOrder = (o: OrderPayload) =>
		cartConfigForOrder({
			settings: { ...config, calcTaxes: true, priceNumDecimals: 2, taxBasedOn: 'shipping' },
			rates,
			baseLocation: { country: 'AU' },
			order: o,
		} as never);
	const taxes = [{ id: 1, total: '10', subtotal: '10' }];
	const taxed = { ...line, total: '100', subtotal: '100', total_tax: '10', subtotal_tax: '10' };
	const cash = { id: 'cash', status: 'captured', amount: '50', refunded_amount: '0' };
	const order = record({
		...payload,
		status: 'pos-partial',
		line_items: [{ ...taxed, quantity: 1, taxes }],
		total: '110',
		meta_data: [{ key: '_wcpos_payments', value: { schema: 1, payments: [cash] } }],
	} as never);
	const intent = { billing: { country: 'NZ' }, shipping: { country: 'NZ' } };
	const deps = { configForOrder, ownedElsewhere: false, taxStatusFor: () => undefined };
	// The customer write as use-set-cart-customer builds it.
	const data = (current: OrderPayload) => ({
		...intent,
		...retaxForCustomerWrite(current, intent, deps).lines,
	});
	const writes: object[] = [];
	const result = await settleCartWrite(
		{ document: order, data, queue: {} as never },
		{
			localPatch: ({ changes }) => {
				writes.push(changes(order.payload));
				return Promise.resolve(order);
			},
			commitAtBoundary: jest.fn(),
			configForOrder,
			serverOwnsMoney: () => false,
		}
	);
	expect(result).toBe(order);
	expect(writes).toEqual([
		expect.objectContaining({
			line_items: [expect.objectContaining({ total: '100', total_tax: '15' })],
			total: '115',
		}),
	]);
});

describe('stored-value lock', () => {
	const entry = {
		extension: 'pw',
		order_shape: 'reduces_total',
		kind: 'gift_card',
		line_id: '1',
		code: 'PW1',
		display: 'Gift card',
		amount: '30.00',
	};
	const cases: [string, Record<string, unknown>][] = [
		['quantity change', { line_items: [{ ...line, quantity: 2 }] }],
		['fee change', { fee_lines: [{ name: 'Fee', total: '2' }] }],
		['shipping change', { shipping_lines: [{ method_title: 'Post', total: '3' }] }],
		['coupon change', { coupon_lines: [{ code: 'ten' }] }],
		['customer and billing change', { billing: { country: 'NZ' }, customer_id: 7 }],
		['VAT exemption change', { meta_data: [{ key: 'is_vat_exempt', value: 'yes' }] }],
		['name-only line edit', { line_items: [{ ...line, name: 'New name' }] }],
	];
	const coupons: CartWriteCoupons = {
		context: {
			coupons: new Map([['ten', { code: 'ten', discount_type: 'percent', amount: '10' }]]),
			productCategories: new Map(),
		},
		missing: { deny: { reasonKey: 'missing' } },
	};
	async function write(data: Record<string, unknown>, held: boolean, status = 'pos-open') {
		const document = record({ ...payload, status });
		const resident = { ...document.payload, ...(held && { stored_value: [entry] }) };
		const before = JSON.parse(JSON.stringify(resident));
		const commitAtBoundary = jest.fn();
		const result = await settleCartWrite(
			{ document, data, queue: {} as OrderMutationContext, coupons },
			{
				localPatch: ({ changes }) => Object.assign(resident, changes(resident)),
				configForOrder: () => config,
				serverOwnsMoney: () => false,
				commitAtBoundary,
			}
		);
		return { resident, before, commitAtBoundary, result };
	}
	it('a paying order refuses an existing-cart write with the still-checking refusal', async () => {
		const release = markStoredValuePaying('target');
		try {
			const { resident, before, commitAtBoundary, result } = await write(cases[0][1], false);
			expect(result).toEqual(STORED_VALUE_CHECKING);
			expect(resident).toEqual(before);
			expect(commitAtBoundary).not.toHaveBeenCalled();
		} finally {
			release();
		}
	});
	it('a closed order carrying stored value still answers order_changed_retry, not the stored-value lock', async () => {
		const { resident, before, commitAtBoundary, result } = await write(
			cases[0][1],
			true,
			'completed'
		);
		expect(result).toEqual({ deny: { reasonKey: 'pos_checkout.order_changed_retry' } });
		expect(resident).toEqual(before);
		expect(commitAtBoundary).not.toHaveBeenCalled();
	});
	it.each(cases)(
		'refuses %s while the order carries a confirmed stored-value entry',
		async (_, data) => {
			const { resident, before, commitAtBoundary, result } = await write(data, true);
			expect(result).toEqual(STORED_VALUE_LOCKED);
			expect(resident).toEqual(before);
			expect(commitAtBoundary).not.toHaveBeenCalled();
		}
	);
	it('the same writes go through once the stored-value entry is removed', async () => {
		for (const [, data] of cases) {
			const { resident, result } = await write(data, false);
			expect(result).toBe(resident);
			expect(resident).toMatchObject(data);
		}
	});
});

describe('an order queued for deletion', () => {
	const superseded = () =>
		Object.assign(new Error('queued for deletion'), { code: 'write-superseded-by-delete' });
	const queue = { dispatchToken: {} } as OrderMutationContext;
	const refused = { deny: { reasonKey: 'pos_cart.order_being_removed' } };

	it('refuses the edit when the local write is superseded by the delete', async () => {
		const commitAtBoundary = jest.fn();
		await expect(
			settleCartWrite(
				{ document: record(), data: { billing: { country: 'NZ' } }, queue },
				{
					localPatch: () => Promise.reject(superseded()),
					commitAtBoundary,
					configForOrder: () => config,
					serverOwnsMoney: () => false,
				}
			)
		).resolves.toEqual(refused);
		expect(commitAtBoundary).not.toHaveBeenCalled();
	});

	it('refuses the edit when the boundary commit is superseded by the delete', async () => {
		const order = record();
		order.payload.line_items = [
			{ ...line, total: '3' },
			{ ...line, total: '9', quantity: 3 },
		];
		order.payload.status = 'pos-partial';
		order.payload.meta_data = [
			{
				key: '_wcpos_payments',
				value: {
					schema: 1,
					payments: [{ id: 'leg', status: 'captured', amount: '4', refunded_amount: '0' }],
				},
			},
		];
		const localPatch = jest.fn(async () => order);
		const commitAtBoundary = jest.fn(() => Promise.reject(superseded()));
		await expect(
			settleCartWrite(
				{ document: order, data: { line_items: order.payload.line_items.slice(0, 1) }, queue },
				{
					localPatch: resolveCartWrite(localPatch),
					commitAtBoundary,
					configForOrder: () => config,
					serverOwnsMoney: () => false,
				}
			)
		).resolves.toEqual(refused);
		expect(localPatch).toHaveBeenCalledTimes(1);
		expect(commitAtBoundary).toHaveBeenCalledTimes(1);
	});

	it('rethrows any other failure unchanged', async () => {
		const other = Object.assign(new Error('other'), { code: 'something-else' });
		const result = settleCartWrite(
			{ document: record(), data: { billing: { country: 'NZ' } }, queue },
			{
				localPatch: () => Promise.reject(other),
				commitAtBoundary: jest.fn(),
				configForOrder: () => config,
				serverOwnsMoney: () => false,
			}
		);
		await expect(result).rejects.toBe(other);
	});
});
