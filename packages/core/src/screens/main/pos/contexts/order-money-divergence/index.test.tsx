/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { act, render, screen } from '@testing-library/react';
import { of } from 'rxjs';

import { ExtraDataContext } from '../../../contexts/extra-data/context';
import {
	OrderMoneyDivergenceProvider,
	STORE_LEVEL_DIVERGENCE_THRESHOLD,
	useOrderMoneyDivergence,
	useServerOwnsMoneyReader,
} from './index';

type Event = { type: string; [key: string]: unknown };
const listeners = new Set<(event: Event) => void>();
const mockEngine = {
	status: () => ({ activeScopeId: 'scope-1' }),
	events: (callback: (event: Event) => void) => {
		listeners.add(callback);
		return () => listeners.delete(callback);
	},
};
const mockReadResidentOrder = jest.fn();
const mockReadCouponContext = jest.fn();
let mockCatalog: Record<string, string>;
jest.mock('@wcpos/query', () => ({ useQueryRuntime: () => ({ engine: mockEngine }) }));
jest.mock('@wcpos/query/record-readers', () => ({
	readResidentOrder: (...args: unknown[]) => mockReadResidentOrder(...args),
}));
jest.mock('../../hooks/use-coupon-context', () => ({
	readCouponContext: (...args: unknown[]) => mockReadCouponContext(...args),
}));

const field = (field: string, expected: string, got: string) => ({
	field,
	expected,
	got,
	decimals: 2,
});
const credit = field('coupon_lines[u1].discount', '0.00', '50.00');
const discount = field('discount_total', '0.00', '50.00');
const total = field('total', '110.00', '60.00');
const sale = [credit, discount, total];
const pluginType = { type: 'acme_credit', calc: 'store', offline: 'none' };
const data = { couponTypes: { schema: 1, coupon_types: [pluginType] } };

function resident(...lines: [string, string, string][]) {
	const coupon_lines = lines.map(([uuid, code, discount]) => ({
		code,
		discount,
		discount_tax: '0.00',
		meta_data: [{ key: '_woocommerce_pos_uuid', value: uuid }],
	}));
	return { toJSON: () => ({ payload: { coupon_lines } }) };
}
const ack = resident(['u1', 'CREDIT', '50.00']);
const readerRef = React.createRef<ReturnType<typeof useServerOwnsMoneyReader>>();

beforeEach(() => {
	jest.resetAllMocks();
	listeners.clear();
	mockCatalog = { credit: 'acme_credit' };
	mockReadResidentOrder.mockResolvedValue(ack);
	mockReadCouponContext.mockImplementation(async (_runtime, { storeCalculatedTypes }) => ({
		storeCalculated: new Map(
			Object.entries(mockCatalog).filter(([, type]) => storeCalculatedTypes.has(type))
		),
	}));
});

function Probe({ id }: { id: string }) {
	const { divergence, serverOwnsMoney, divergedOrderCount } = useOrderMoneyDivergence(id);
	const reader = useServerOwnsMoneyReader();
	React.useImperativeHandle(readerRef, () => reader, [reader]);
	return (
		<span
			data-testid={id}
			data-mutation={divergence?.mutationId}
		>{`${divergence ? 'banner' : 'none'}:${serverOwnsMoney}:${divergedOrderCount}`}</span>
	);
}

function mount(slotData: Record<string, Record<string, unknown>> | null = data, ids = ['order-a']) {
	const context = slotData && {
		extraData: {
			get: (key?: string) => (key ? slotData[key] : slotData),
			get$: () => of(undefined),
			$: of(slotData),
		},
	};
	const tree = () => {
		const provider = (
			<OrderMoneyDivergenceProvider>
				{ids.map((id) => (
					<Probe key={id} id={id} />
				))}
			</OrderMoneyDivergenceProvider>
		);
		return context ? (
			<ExtraDataContext.Provider value={context}>{provider}</ExtraDataContext.Provider>
		) : (
			provider
		);
	};
	const { rerender } = render(tree());
	return () => act(() => rerender(tree()));
}

function emit(event: Event) {
	act(() => {
		for (const listener of listeners) listener(event);
	});
}
function compare(fields = sale, recordId = 'order-a', mutationId = 'm1') {
	emit({ type: 'order-money-divergence', collection: 'orders', recordId, mutationId, fields });
}
const flush = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
const text = (id = 'order-a') => screen.getByTestId(id).textContent;
// The engine refuses each of these (ambiguous code SC12, absent or non-declaring coupon_info SC10/SC7,
// exact residual), and its verdict is final: the declaration and the resident order are in place,
// and neither is read.
it('EV1 one declared line on an order holding the same code twice banners and counts', async () => {
	mockReadResidentOrder.mockResolvedValue(
		resident(['u1', 'CREDIT', '25.00'], ['u2', 'CREDIT', '25.00'])
	);
	mount();
	compare([
		{ ...credit, got: '25.00' },
		{ ...total, got: '85.00' },
	]);
	expect(readerRef.current?.('order-a')).toBe(true);
	await flush();
	expect(text()).toBe('banner:true:1');
	expect(mockReadResidentOrder).not.toHaveBeenCalled();
});

it('EV2 a declared code whose line carries no coupon_info banners and counts', async () => {
	mount();
	compare();
	await flush();
	expect(text()).toBe('banner:true:1');
	expect(mockReadResidentOrder).not.toHaveBeenCalled();
});

it('EV3 a declared line one minor unit away from the total banners and counts', async () => {
	mount();
	compare([credit, discount, { ...total, got: '60.01' }]);
	await flush();
	expect(text()).toBe('banner:true:1');
	expect(mockReadResidentOrder).not.toHaveBeenCalled();
});

it('EV6 a declared code whose coupon_info does not declare it banners and counts', async () => {
	const coupon_info = { key: 'coupon_info', value: [27, 'CREDIT', 'fixed_cart', 50] };
	const [line] = ack.toJSON().payload.coupon_lines;
	const coupon_lines = [{ ...line, meta_data: [...line.meta_data, coupon_info] }];
	mockReadResidentOrder.mockResolvedValue({ toJSON: () => ({ payload: { coupon_lines } }) });
	mount();
	compare();
	await flush();
	expect(text()).toBe('banner:true:1');
	expect(mockReadResidentOrder).not.toHaveBeenCalled();
});

it('EV4 three coupon divergences reach the store threshold', async () => {
	const ids = ['order-a', 'order-b', 'order-c'];
	mount(data, ids);
	for (const id of ids) compare(sale, id);
	await flush();
	for (const id of ids) expect(text(id)).toBe(`banner:true:${STORE_LEVEL_DIVERGENCE_THRESHOLD}`);
});

it('EV5 unrelated line tax shows the banner and counts', () => {
	mount();
	compare([...sale, field('line_items[l1].total_tax', '1.00', '1.10')]);
	expect(text()).toBe('banner:true:1');
});
