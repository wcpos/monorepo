/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { act, render } from '@testing-library/react';

import type { QueryHandle } from '@wcpos/query';

import {
	type CurrentOrderActions,
	CurrentOrderProvider,
	type OpenOrderHit,
	useCurrentOrderActions,
} from './index';

jest.mock('@wcpos/query', () => ({
	useRecordField: <T,>(record: T, select: (value: T) => unknown) =>
		record ? select(record) : undefined,
	isSentAwayFromTill: jest.requireActual('../../../../../../../query/src/open-orders-scope')
		.isSentAwayFromTill,
}));

jest.mock('expo-router', () => ({
	useRouter: () => ({ setParams: jest.fn() }),
}));

jest.mock('@wcpos/utils/platform', () => ({
	Platform: { isWeb: false },
}));

jest.mock('./use-new-order', () => ({
	useNewOrder: () => ({ newOrder: { uuid: 'new-order' } }),
}));

const { fakeQueryHandle } = jest.requireActual('@wcpos/core-test/fake-query-handle') as {
	fakeQueryHandle: (initial?: Record<string, unknown>) => QueryHandle;
};

/** The open-orders handle the POS layout owns, answered with these hits. */
function openOrdersHandle(hits: OpenOrderHit[]): QueryHandle {
	return fakeQueryHandle({ ready: true, result: { hits } });
}

function orderRecord(uuid: string) {
	return { uuid, payload: {} } as unknown as import('@wcpos/query').EngineRecord<'orders'>;
}

let actions: CurrentOrderActions | undefined;
const reads: { marker: string; uuid: string | undefined }[] = [];

function CaptureActions() {
	const currentOrderActions = useCurrentOrderActions();
	React.useEffect(() => {
		actions = currentOrderActions;
	}, [currentOrderActions]);
	return null;
}

/**
 * Reads getCurrentOrderRecord() from a passive effect. Child passive effects run BEFORE the
 * parent provider's passive effects, so this stands in for any post-commit callback
 * (e.g. the hardware-scan RxJS subscription) that fires before the provider's own
 * passive effects flush.
 */
function ReadOnMarkerChange({ marker }: { marker: string }) {
	const currentOrderActions = useCurrentOrderActions();
	React.useEffect(() => {
		reads.push({
			marker,
			uuid: currentOrderActions.getCurrentOrderRecord().uuid,
		});
	}, [marker, currentOrderActions]);
	return null;
}

function App({ marker, handle }: { marker: string; handle: QueryHandle }) {
	return (
		<React.Suspense fallback={null}>
			{/* The provider takes the default-customer resource as a prop: it is built by
			    `(pos)/_layout.tsx`, ABOVE this boundary, so a Suspense retry cannot rebuild it.
			    `useNewOrder` is mocked here, so any value stands in. */}
			<CurrentOrderProvider
				handle={handle}
				scope="7:2:r1"
				defaultCustomerResource={{} as never}
				currentOrderUUID="order-a"
			>
				<CaptureActions />
				<ReadOnMarkerChange marker={marker} />
			</CurrentOrderProvider>
		</React.Suspense>
	);
}

describe('CurrentOrderProvider getCurrentOrderRecord', () => {
	beforeEach(() => {
		actions = undefined;
		reads.length = 0;
	});

	/**
	 * #1294 P1: a scan subscription callback can resolve getCurrentOrderRecord() after the
	 * commit that switched orders but before the provider's passive effects run. If the
	 * currentOrderRef write lives in a passive useEffect, that reader gets the PREVIOUS
	 * order and the scanned item lands in the wrong cart. The ref write must be
	 * commit-synchronous (layout), so every post-commit reader sees the new order.
	 */
	it('resolves the just-switched order for readers that run before the provider passive effects', () => {
		const handle = openOrdersHandle([
			{ id: 'order-a', record: orderRecord('record-a') },
			{ id: 'order-b', record: orderRecord('record-b') },
		]);

		const { rerender } = render(<App marker="initial" handle={handle} />);

		expect(actions).toBeDefined();
		expect(actions!.getCurrentOrderRecord().uuid).toBe('record-a');

		act(() => {
			// One batch: switch the order and give the reader a new marker so its passive
			// effect re-fires in the same commit — before the provider's passive effects.
			actions!.setCurrentOrderID('order-b');
			rerender(<App marker="switched" handle={handle} />);
		});

		const switchedRead = reads.find((read) => read.marker === 'switched');
		expect(switchedRead).toBeDefined();
		expect(switchedRead!.uuid).toBe('record-b');
		expect(actions!.getCurrentOrderRecord().uuid).toBe('record-b');
	});
});

it('retains the selected ID after query removal, but tracks an explicit switch', () => {
	const view = render(
		<App
			marker="present"
			handle={openOrdersHandle([{ id: 'order-a', record: orderRecord('order-a') }])}
		/>
	);
	view.rerender(<App marker="removed" handle={openOrdersHandle([])} />);
	expect(actions!.getCurrentOrderRecord().uuid).toBe('new-order');
	expect(actions!.getCurrentOrderID()).toBe('order-a');
	act(() => actions!.setCurrentOrderID('order-b'));
	expect(actions!.getCurrentOrderID()).toBe('order-b');
});
