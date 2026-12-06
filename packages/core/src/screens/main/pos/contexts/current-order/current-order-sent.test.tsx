/** @jest-environment jsdom */
import * as React from 'react';

import { act, render, screen } from '@testing-library/react';

import { withAwaitingCustomer } from '@wcpos/order-math';
import type { EngineRecord, QueryHandle } from '@wcpos/query';

import {
	type CurrentOrderActions,
	CurrentOrderProvider,
	type OpenOrderHit,
	useCurrentOrder,
	useCurrentOrderActions,
} from './index';

jest.mock('expo-router', () => ({ useRouter: () => ({ setParams: jest.fn() }) }));
jest.mock('./use-new-order', () => ({
	useNewOrder: () => ({ newOrder: { uuid: 'new-order', payload: {} } }),
}));
jest.mock('@wcpos/query', () => ({
	useRecordField: <T,>(record: T, select: (value: T) => unknown) =>
		record ? select(record) : undefined,
	isSentAwayFromTill: jest.requireActual('../../../../../../../query/src/open-orders-scope')
		.isSentAwayFromTill,
}));
const { fakeQueryHandle } = jest.requireActual('@wcpos/core-test/fake-query-handle') as {
	fakeQueryHandle: (initial: Record<string, unknown>) => QueryHandle;
};
const handleFor = (hits: OpenOrderHit[]) => fakeQueryHandle({ ready: true, result: { hits } });
const hitFor = (uuid: string, status: string, meta_data: unknown[] = []) => ({
	id: uuid,
	record: { uuid, payload: { status, meta_data } } as unknown as EngineRecord<'orders'>,
});
const stamp = withAwaitingCustomer([], {
	method_id: 'wcpos_email_invoice',
	attempt_id: 'invoice-1',
	destination: 'a@b.c',
	sent_at_gmt: '2026-12-05T10:00:00Z',
	cashier_id: 7,
});
let actions: CurrentOrderActions;
function Probe() {
	const { currentOrderRecord, openOrders } = useCurrentOrder();
	const currentActions = useCurrentOrderActions();
	React.useEffect(() => {
		actions = currentActions;
	}, [currentActions]);
	return (
		<>
			<span data-testid="displayed">{currentOrderRecord.uuid}</span>
			<span data-testid="open">{openOrders.map((hit) => hit.id).join(',')}</span>
		</>
	);
}
function App({ handle, current }: { handle: QueryHandle; current?: string }) {
	return (
		<CurrentOrderProvider
			handle={handle}
			scope="7:2:r1"
			defaultCustomerResource={{} as never}
			currentOrderUUID={current}
		>
			<Probe />
		</CurrentOrderProvider>
	);
}
const open = () => screen.getByTestId('open').textContent;

it('P1: a sent order is not among the open orders while another is current', () => {
	render(<App handle={handleFor([hitFor('a', 'pos-open'), hitFor('b', 'pending', stamp)])} />);
	expect(open()).toBe('a');
});
describe('the sent order is current', () => {
	const mount = () => {
		const b = hitFor('b', 'pending', stamp);
		const view = render(<App handle={handleFor([hitFor('a', 'pos-open'), b])} current="b" />);
		return { b, view };
	};
	it('P2: keeps it while it is current', () => {
		mount();
		expect(open()).toBe('a,b');
		expect(screen.getByTestId('displayed').textContent).toBe('b');
	});
	it('P3: drops it once the current order moves to a new one', () => {
		mount();
		act(() => actions.setCurrentOrderID(''));
		expect(open()).toBe('a');
	});
	it('P4: a cancelled invoice back at pos-open returns to the open orders', () => {
		const { b, view } = mount();
		act(() => actions.setCurrentOrderID(''));
		expect(open()).toBe('a');
		(b.record.payload as { status: string }).status = 'pos-open';
		view.rerender(<App handle={handleFor([hitFor('a', 'pos-open'), b])} current="b" />);
		expect(open()).toBe('a,b');
	});
});
