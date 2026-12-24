/** @jest-environment jsdom */
import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';

import * as React from 'react';

import { act, render } from '@testing-library/react';
import { addRxPlugin, createRxDatabase } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';

import { Toast } from '@wcpos/components/toast';
import {
	createContactClearer as createClearer,
	resetCashierCollections,
	scopeHoldsField,
} from '@wcpos/query';
import { hasWithheldData } from '@wcpos/query/store-local';
import { createEngineDatabase, createFakeEngine, engineOrder } from '@wcpos/query/testing';
import { clearCashierCapabilities, recordCashierProfile } from '@wcpos/query/user-db';
import { recordMutationQueueSchema } from '@wcpos/sync-core';

import { receiptEmailQueueLiteral } from '../../../../database/src/collections/schemas/receipt-email-queue';
import { createContactClearer } from '../../../../query/src/withheld-contacts';
import { COST_FIELD } from '../../screens/main/contexts/withheld-fields';
import { readCashierPermissions } from './read-cashier-permissions';
import { CapabilityResetBridge } from './capability-reset-bridge';

import type { CapabilityResets } from '../../contexts/permissions/capability-resets';

let mockResets: CapabilityResets = {};
const mockContacts = {
	start: jest.fn(async () => {}),
	stop: jest.fn(async () => {}),
	remember: jest.fn(async () => {}),
};
const mockMark = jest.fn();
const mockSession = {
	storeDB: {},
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
jest.mock('../offline-pin/store', () => ({}));
jest.mock('@wcpos/hooks/use-http-client', () => ({
	PREFLIGHT_BLOCK: jest.requireActual('../../../../hooks/src/use-http-client/request-state-manager')
		.PREFLIGHT_BLOCK,
}));
jest.mock('@wcpos/query/user-db', () =>
	jest.requireActual('../../../../query/src/user-db/credentials')
);
jest.mock('@wcpos/query/store-local', () => ({
	markWithheldData: (...args: unknown[]) => mockMark(...args),
	unmarkWithheldData: jest.fn(),
	hasWithheldData: jest.fn(async () => false),
}));
jest.mock('@wcpos/query', () => ({
	createContactClearer: jest.fn(() => mockContacts),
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
	mockResets = { cap_a: { targets: ['products'], withheld: ['secret_a'] } };
	mockSession.wpCredentials = { capabilities: ['cap_a'] };
	mockActive.identity = { site: 'x', storeId: 7, cashierId: 42 };
	reset.mockClear();
	jest.mocked(createClearer).mockClear();
	mockContacts.remember.mockClear();
	mockContacts.start.mockClear();
	mockContacts.stop.mockClear();
	mockMark.mockClear();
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

describe('the shipped cost row', () => {
	const capability = 'view_woocommerce_pos_costs';
	const targets = ['products', 'orders', 'refunds'];

	beforeEach(() => {
		mockResets = jest.requireActual(
			'../../contexts/permissions/capability-resets'
		).CAPABILITY_RESETS;
		mockSession.wpCredentials = { capabilities: [] };
		holds.mockResolvedValue(false);
	});

	it('C1: losing the permission resets with the cost withheld', async () => {
		mockSession.wpCredentials = { capabilities: [capability] };
		const view = mount();
		await flush();
		expect(reset).not.toHaveBeenCalled();
		await view.grant(['edit_products']);
		expect(reset).toHaveBeenCalledTimes(1);
		expect(reset).toHaveBeenCalledWith(mockEngine, targets, {
			scopeId: 'scope-1',
			withheld: new Set([COST_FIELD]),
		});
	});

	it('C2: gaining the permission resets with nothing withheld', async () => {
		const view = mount();
		await flush();
		expect(reset).not.toHaveBeenCalled();
		await view.grant([capability]);
		expect(reset).toHaveBeenCalledTimes(1);
		expect(reset).toHaveBeenCalledWith(mockEngine, targets, {
			scopeId: 'scope-1',
			withheld: new Set(),
		});
	});

	it('C3: a permission lost while the app was closed is reconciled at mount', async () => {
		holds.mockImplementation(async (_engine, collection) => collection === 'refunds');
		mount();
		await flush();
		expect(reset).toHaveBeenCalledTimes(1);
		expect(reset).toHaveBeenCalledWith(mockEngine, targets, {
			scopeId: 'scope-1',
			withheld: new Set([COST_FIELD]),
		});
		expect(holds).toHaveBeenCalledWith(mockEngine, 'refunds', COST_FIELD, 'scope-1');
	});

	it('C4: a till whose data carries no cost does nothing at mount', async () => {
		mount();
		await flush();
		expect(reset).not.toHaveBeenCalled();
		expect(toast).not.toHaveBeenCalled();
		for (const collection of ['products', 'variations', 'orders', 'refunds'])
			expect(holds).toHaveBeenCalledWith(mockEngine, collection, COST_FIELD, 'scope-1');
	});

	it('C5: a store before the permission registry changes nothing', async () => {
		const version = mockSession.site.wcpos_version;
		mockSession.site.wcpos_version = '2.0.5';
		try {
			mockSession.wpCredentials = { capabilities: undefined };
			const view = mount();
			await flush();
			await view.grant(['edit_products']);
			expect(reset).not.toHaveBeenCalled();
			expect(holds).not.toHaveBeenCalled();
			expect(toast).not.toHaveBeenCalled();
		} finally {
			mockSession.site.wcpos_version = version;
		}
	});
});

describe('the shipped contact row', () => {
	const cost = 'view_woocommerce_pos_costs';
	const contact = 'view_woocommerce_pos_customer_details';
	const targets = ['customers', 'orders'];
	const options = { scopeId: 'scope-1', withheld: new Set() };

	beforeEach(() => {
		mockResets = jest.requireActual(
			'../../contexts/permissions/capability-resets'
		).CAPABILITY_RESETS;
		mockSession.wpCredentials = { capabilities: [cost] };
		holds.mockResolvedValue(false);
	});

	it('B1 creates a fresh clearer on loss after a gain', async () => {
		mockSession.wpCredentials = { capabilities: [cost, contact] };
		const view = mount();
		await flush();
		await view.grant([cost]);
		await view.grant([cost, contact]);
		await view.grant([cost]);
		expect(createClearer).toHaveBeenCalledTimes(2);
	});

	it('B2 losing the contact permission remembers queued addresses before reset', async () => {
		mockSession.wpCredentials = { capabilities: [cost, contact] };
		const view = mount();
		await flush();
		expect(mockContacts.remember).not.toHaveBeenCalled();
		await view.grant([cost]);
		expect(mockContacts.remember).toHaveBeenCalledTimes(1);
		expect(reset).toHaveBeenCalledTimes(1);
		expect(mockContacts.remember.mock.invocationCallOrder[0]).toBeLessThan(
			reset.mock.invocationCallOrder[0]
		);
	});

	it('D1: losing the permission resets with nothing withheld', async () => {
		mockSession.wpCredentials = { capabilities: [cost, contact] };
		const view = mount();
		await flush();
		expect(reset).not.toHaveBeenCalled();
		await view.grant([cost]);
		expect(reset).toHaveBeenCalledTimes(1);
		expect(reset).toHaveBeenCalledWith(mockEngine, targets, options);
	});

	it('D2: gaining the permission resets the same collections', async () => {
		const view = mount();
		await flush();
		expect(reset).not.toHaveBeenCalled();
		await view.grant([cost, contact]);
		expect(reset).toHaveBeenCalledTimes(1);
		expect(reset).toHaveBeenCalledWith(mockEngine, targets, options);
	});

	it('E3 unknown list, stored list, offline and 401 leave contacts alone until confirmation', async () => {
		mockSession.wpCredentials = { capabilities: undefined };
		const view = mount();
		await flush();
		expect(mockMark).not.toHaveBeenCalled();
		const credentials = {
			uuid: 'e3',
			capabilities: [cost],
			getLatest: () => ({ id: 7, capabilities: [cost], incrementalModify: jest.fn() }),
			incrementalPatch: jest.fn(),
		};
		mockSession.wpCredentials = credentials;
		view.rerender(<CapabilityResetBridge storeId={7} cashierId={42} />);
		await flush();
		expect(mockMark).toHaveBeenCalledWith(mockSession.storeDB, 'scope-1', contact);
		const get = jest.fn();
		const read = () =>
			readCashierPermissions({
				http: { get },
				site: { ...mockSession.site, wcpos_api_url: 'https://store.test/' } as never,
				wpCredentials: credentials as never,
				userDB: {} as never,
				user: {} as never,
			});
		get
			.mockRejectedValueOnce(new Error('offline'))
			.mockRejectedValueOnce({ response: { status: 401 } });
		expect(await read()).toEqual({ kind: 'offline' });
		expect(await read()).toEqual({ kind: 'expired' });
		expect(mockContacts.start).not.toHaveBeenCalled();
		get.mockResolvedValue({ data: { id: 7, capabilities: [cost] } });
		await act(async () => {
			await read();
		});
		await flush();
		expect(mockContacts.start).toHaveBeenCalledTimes(1);
		expect(reset).not.toHaveBeenCalled();
		expect(toast).not.toHaveBeenCalled();
		mockContacts.stop.mockClear();
		await act(async () => {
			await clearCashierCapabilities(credentials as never);
		});
		expect(mockContacts.stop).toHaveBeenCalled();
	});

	it('H2 an upgrade waits for a new list before clearing contacts in place', async () => {
		Object.assign(globalThis, { TextEncoder });
		Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
		addRxPlugin(RxDBLocalDocumentsPlugin);
		const db = await createEngineDatabase(['customers', 'orders']);
		await db.addCollections({ recordMutations: { schema: recordMutationQueueSchema } });
		const storeDB = await createRxDatabase({
			name: 'upgrade',
			storage: getRxStorageMemory(),
			localDocuments: true,
			multiInstance: false,
		});
		await storeDB.addCollections({ receipt_email_queue: { schema: receiptEmailQueueLiteral } });
		const billing = { email: 'pat@example.test' };
		const doc = await db.collections.orders.insert(engineOrder({ uuid: 'sale', id: 1, billing }));
		const engine = createFakeEngine(db);
		const scopeId = mockActive.scopeId;
		jest.spyOn(engine, 'status').mockReturnValue({ ...engine.status(), activeScopeId: scopeId });
		const clearer = createContactClearer({ engine, storeDB, scopeId, logger: { warn: jest.fn() } });
		mockContacts.start.mockImplementationOnce(clearer.start);
		const credentials = { uuid: 'h2', capabilities: [cost], incrementalPatch: jest.fn() };
		mockSession.wpCredentials = credentials;
		const record = (registry: boolean) =>
			recordCashierProfile(
				{} as never,
				credentials as never,
				{ capabilities: [cost] },
				{ userUuid: 'user', siteUuid: 'site', registry }
			);
		const version = mockSession.site.wcpos_version;
		try {
			mockSession.site.wcpos_version = '2.0.5';
			await record(false);
			const view = mount();
			await flush();
			mockSession.site.wcpos_version = '2.1.0';
			view.rerender(<CapabilityResetBridge storeId={7} cashierId={42} />);
			await flush();
			expect(mockContacts.start).not.toHaveBeenCalled();
			expect(doc.getLatest().toJSON()).toHaveProperty('payload.billing.email', billing.email);
			await act(() => record(true));
			await flush();
			expect(mockContacts.start).toHaveBeenCalledTimes(1);
			await mockContacts.start.mock.results[0].value;
			expect(doc.getLatest().toJSON()).not.toHaveProperty('payload.billing.email');
		} finally {
			mockSession.site.wcpos_version = version;
			await clearer.stop();
			await db.close();
			await storeDB.remove();
		}
	});

	it('F10 an old store must answer before a held contact mark triggers a reset', async () => {
		const version = mockSession.site.wcpos_version;
		mockSession.site.wcpos_version = '2.0.5';
		const credentials = { uuid: 'f10', capabilities: [], incrementalPatch: jest.fn() };
		mockSession.wpCredentials = credentials;
		jest.mocked(hasWithheldData).mockResolvedValueOnce(true);
		try {
			mount();
			await flush();
			expect(reset).not.toHaveBeenCalled();
			await act(() =>
				recordCashierProfile(
					{} as never,
					credentials as never,
					{ capabilities: [] },
					{
						userUuid: 'user',
						siteUuid: 'site',
						registry: false,
					}
				)
			);
			await flush();
			expect(reset).toHaveBeenCalledTimes(1);
			expect(reset).toHaveBeenCalledWith(mockEngine, targets, options);
		} finally {
			mockSession.site.wcpos_version = version;
		}
	});

	it('D4: a till whose sent records carry no contact details does nothing at mount', async () => {
		mount();
		await flush();
		expect(reset).not.toHaveBeenCalled();
		expect(toast).not.toHaveBeenCalled();
	});
});
