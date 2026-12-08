/** @jest-environment jsdom */
import * as React from 'react';

import { act, render } from '@testing-library/react';

import { Toast } from '@wcpos/components/toast';
import { resetCashierCollections, scopeHoldsField } from '@wcpos/query';

import { CapabilityResetBridge } from './capability-reset-bridge';

import type { CapabilityResets } from '../../contexts/permissions/capability-resets';

let mockResets: CapabilityResets = {};
const mockSession = {
	site: { wcpos_version: '2.1.0' },
	wpCredentials: { capabilities: ['cap_a'] as string[] | undefined },
};
const mockActive = { scopeId: 'scope-1', identity: { site: 'x', storeId: 7, cashierId: 42 } };
const mockEngine = { whenActive: jest.fn(async () => mockActive) };

jest.mock('../../contexts/permissions/capability-resets', () => ({
	...jest.requireActual('../../contexts/permissions/capability-resets'),
	get CAPABILITY_RESETS() {
		return mockResets;
	},
}));
jest.mock('../../contexts/app-state', () => ({ useStoreSession: () => mockSession }));
jest.mock('../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('@wcpos/components/toast', () => ({ Toast: { show: jest.fn() } }));
jest.mock('@wcpos/query', () => ({
	useQueryRuntime: () => ({ engine: mockEngine }),
	useDocField: (doc: unknown, select: (value: unknown) => unknown) => select(doc),
	resetCashierCollections: jest.fn(async () => undefined),
	scopeHoldsField: jest.fn(async () => false),
}));

const reset = jest.mocked(resetCashierCollections);
const holds = jest.mocked(scopeHoldsField);
const toast = jest.mocked(Toast.show);
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

function mount() {
	const view = render(<CapabilityResetBridge storeId={7} cashierId={42} />);
	return {
		...view,
		grant: async (capabilities: string[] | undefined) => {
			mockSession.wpCredentials = { capabilities };
			view.rerender(<CapabilityResetBridge storeId={7} cashierId={42} />);
			await flush();
		},
	};
}

beforeEach(() => {
	mockResets = { cap_a: { collections: ['products'], withheld: ['secret_a'] } };
	mockSession.wpCredentials = { capabilities: ['cap_a'] };
	mockActive.identity = { site: 'x', storeId: 7, cashierId: 42 };
	reset.mockClear();
	holds.mockClear();
	toast.mockClear();
	mockEngine.whenActive.mockClear();
});

it('bridge: an empty map never resets, scans or toasts', async () => {
	mockResets = {};
	mockSession.wpCredentials = { capabilities: [] };
	const view = mount();
	await flush();
	await view.grant(['cap_a']);
	await view.grant([]);
	expect(reset).not.toHaveBeenCalled();
	expect(holds).not.toHaveBeenCalled();
	expect(toast).not.toHaveBeenCalled();
	expect(mockEngine.whenActive).not.toHaveBeenCalled();
});

it('bridge: a capability list change resets the active scope with its scopeId', async () => {
	const view = mount();
	await flush();
	expect(reset).not.toHaveBeenCalled();
	await view.grant(['edit_products']);
	expect(reset).toHaveBeenCalledTimes(1);
	expect(reset).toHaveBeenCalledWith(mockEngine, ['products'], {
		scopeId: 'scope-1',
		withheld: new Set(['secret_a']),
	});
});

it("bridge: another cashier's active scope is refused and nothing resets", async () => {
	mockActive.identity = { site: 'x', storeId: 7, cashierId: 99 };
	mockSession.wpCredentials = { capabilities: [] };
	// Not held at mount: the reconcile scan is refused too.
	const view = mount();
	await flush();
	expect(holds).not.toHaveBeenCalled();
	await view.grant(['cap_a']);
	expect(reset).not.toHaveBeenCalled();
	expect(holds).not.toHaveBeenCalled();
});

it('bridge: a refused run shows no toast', async () => {
	const view = mount();
	await flush();
	// The engine switched to another cashier before the layout remounted the bridge.
	mockActive.identity = { site: 'x', storeId: 7, cashierId: 99 };
	await view.grant([]);
	expect(mockEngine.whenActive).toHaveBeenCalled();
	expect(reset).not.toHaveBeenCalled();
	expect(toast).not.toHaveBeenCalled();
});

it('bridge: shows one info toast per reset run', async () => {
	const view = mount();
	await flush();
	expect(toast).not.toHaveBeenCalled();
	await view.grant([]);
	await view.grant(['cap_a']);
	expect(reset).toHaveBeenCalledTimes(2);
	expect(toast).toHaveBeenCalledTimes(2);
	expect(toast).toHaveBeenCalledWith({ type: 'info', title: 'permissions.data_refreshing' });
});

it('bridge: unmount disposes the trigger', async () => {
	const view = mount();
	await flush();
	let finish!: () => void;
	reset.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
	await view.grant([]);
	expect(reset).toHaveBeenCalledTimes(1);
	// A change queued behind the running reset never runs once the bridge is gone.
	mockSession.wpCredentials = { capabilities: ['cap_a'] };
	view.rerender(<CapabilityResetBridge storeId={7} cashierId={42} />);
	view.unmount();
	finish();
	await flush();
	expect(reset).toHaveBeenCalledTimes(1);
	expect(toast).toHaveBeenCalledTimes(1);
});
