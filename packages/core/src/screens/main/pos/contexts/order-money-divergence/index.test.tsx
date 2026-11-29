/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { act, render, screen } from '@testing-library/react';
import { of } from 'rxjs';

import { ExtraDataContext } from '../../../contexts/extra-data/context';
import { DECLARED_READ_TIMEOUT_MS } from './expected-divergence';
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
const mockFindEngineResident = jest.fn();
const mockReadCouponContext = jest.fn();
let mockCatalog: Record<string, string>;
jest.mock('@wcpos/query', () => ({ useQueryRuntime: () => ({ engine: mockEngine }) }));
jest.mock('../../commands/write-order-changes', () => ({
	findEngineResident: (...args: unknown[]) => mockFindEngineResident(...args),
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
const real = [field('total', '10.65', '10.66')];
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
	mockFindEngineResident.mockResolvedValue(ack);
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
function holdRead() {
	let release!: (result: typeof ack) => void;
	mockFindEngineResident.mockReturnValueOnce(
		new Promise<typeof ack>((resolve) => {
			release = resolve;
		})
	);
	return (result = ack) => release(result);
}

it('XP1 takes ownership immediately and stays quiet for after-tax credit', async () => {
	mount();
	compare();
	expect(readerRef.current?.('order-a')).toBe(true);
	await flush();
	expect(text()).toBe('none:true:0');
});

it('XP2 two catalog-declared lines explain the total together', async () => {
	mockCatalog = { cr1: 'acme_credit', cr2: 'acme_credit' };
	mockFindEngineResident.mockResolvedValue(
		resident(['u1', 'CR1', '30.00'], ['u2', 'CR2', '20.00'])
	);
	mount();
	compare([
		{ ...credit, got: '30.00' },
		field('coupon_lines[u2].discount', '0.00', '20.00'),
		discount,
		total,
	]);
	await flush();
	expect(text()).toBe('none:true:0');
});

it('XP3 unrelated line tax shows the banner without reading the resident', () => {
	mount();
	compare([...sale, field('line_items[l1].total_tax', '1.00', '1.10')]);
	expect(text()).toBe('banner:true:1');
	expect(mockFindEngineResident).not.toHaveBeenCalled();
});

it('XP4 three expected orders do not reach the store threshold', async () => {
	const ids = ['order-a', 'order-b', 'order-c'];
	mount(data, ids);
	for (const id of ids) compare(sale, id);
	await flush();
	for (const id of ids) {
		expect(text(id)).toBe('none:true:0');
		expect(Number(text(id)?.split(':')[2])).toBeLessThan(STORE_LEVEL_DIVERGENCE_THRESHOLD);
	}
});

it('XP5 a catalog type outside the declaration shows the banner', async () => {
	mockCatalog = { gift: 'other_gift' };
	mockFindEngineResident.mockResolvedValue(resident(['u1', 'GIFT', '50.00']));
	mount();
	compare();
	await flush();
	expect(text()).toBe('banner:true:1');
});

it('XP6 a core percent coupon cannot be declared store-calculated', async () => {
	mockCatalog = { tenoff: 'percent' };
	mockFindEngineResident.mockResolvedValue(resident(['u1', 'TENOFF', '50.00']));
	mount({
		couponTypes: { schema: 1, coupon_types: [pluginType, { ...pluginType, type: 'percent' }] },
	});
	compare();
	await flush();
	expect(text()).toBe('banner:true:1');
});

it.each([
	['no context', null],
	['absent declaration', {}],
	['unknown schema', { couponTypes: { ...data.couponTypes, schema: 2 } }],
] as const)('XP7 %s keeps synchronous banner and count with no read', (_label, slot) => {
	mount(slot);
	compare();
	expect(text()).toBe('banner:true:1');
	expect(mockFindEngineResident).not.toHaveBeenCalled();
});

it('XP8 ownership is visible while the resident read is held open', async () => {
	const release = holdRead();
	const sample = mount();
	compare();
	expect(readerRef.current?.('order-a')).toBe(true);
	await flush();
	expect(mockFindEngineResident).toHaveBeenCalledTimes(1);
	sample();
	expect(text()).toBe('none:true:0');
	release();
	await flush();
	expect(text()).toBe('none:true:0');
});

it('XP9 queues a real divergence behind an in-flight comparison; its detail wins', async () => {
	const release = holdRead();
	const sample = mount();
	compare();
	await flush();
	compare(real, 'order-a', 'm2');
	await flush();
	sample();
	expect(text()).toBe('none:true:0');
	release();
	await flush();
	expect(text()).toBe('banner:true:1');
	expect(screen.getByTestId('order-a').getAttribute('data-mutation')).toBe('m2');
});

it('XP10 a quietly owned order still counts on a later real divergence', async () => {
	mount();
	compare();
	await flush();
	expect(text()).toBe('none:true:0');
	compare(real, 'order-a', 'm2');
	expect(text()).toBe('banner:true:1');
});

it('XP11 a scope switch discards a pending classification', async () => {
	const release = holdRead();
	mount();
	compare();
	await flush();
	emit({ type: 'scope-switched' });
	release(resident(['u1', 'UNDECLARED', '50.00']));
	await flush();
	expect(readerRef.current?.('order-a')).toBe(false);
	expect(text()).toBe('none:false:0');
});

it.each(['rejected', 'missing'])(
	'XP12 a %s resident read shows the banner and counts',
	async (result) => {
		if (result === 'rejected') mockFindEngineResident.mockRejectedValue(new Error('read failed'));
		else mockFindEngineResident.mockResolvedValue(null);
		mount();
		compare();
		await flush();
		expect(text()).toBe('banner:true:1');
	}
);

it('XP13 a resident read that never settles banners and counts after the read timeout', async () => {
	jest.useFakeTimers();
	try {
		mockFindEngineResident.mockReturnValue(new Promise(() => {}));
		mount();
		compare();
		expect(readerRef.current?.('order-a')).toBe(true);
		await act(async () => {
			await jest.advanceTimersByTimeAsync(DECLARED_READ_TIMEOUT_MS);
		});
		expect(text()).toBe('banner:true:1');
		compare(real, 'order-a', 'm2');
		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.getByTestId('order-a').getAttribute('data-mutation')).toBe('m2');
	} finally {
		jest.useRealTimers();
	}
});

it('XP14 an ack with only the declared line banners and counts', async () => {
	mount();
	compare([credit]);
	await flush();
	expect(text()).toBe('banner:true:1');
});
