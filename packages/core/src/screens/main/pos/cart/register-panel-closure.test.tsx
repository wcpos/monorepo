/** @jest-environment jsdom */
import { webcrypto } from 'node:crypto';
import { TextEncoder } from 'node:util';

import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { createRxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { filter, firstValueFrom, of } from 'rxjs';

import type { ClosureDocument, ClosureRow } from '@wcpos/database';
import { closuresLiteral } from '@wcpos/database/collections/schemas/closures';

import { RegisterPanel } from './register-panel';
import { observeRegisterClosures } from '../../../../../../query/src/register-session/reads';

Object.assign(globalThis, { TextEncoder });
Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });

let mockLastClosure: ClosureDocument;
jest.mock('../../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => ({
		session: null,
		loaded: true,
		binding: { registerName: 'Front', registerId: 'A' },
		canManageCash: true,
		allowed: { countPane: false },
		expected: {},
		movements: [],
		refusedMovements: [],
		heldClosureOrderIds: ['order'],
		lastClosure: mockLastClosure,
	}),
}));
jest.mock('../../../../services/register-session/use-refused-order-ids', () => ({
	useRefusedOrderIds: () => new Set(),
}));
jest.mock('../../../../services/register-session/use-unanswered-order-ids', () => ({
	useUnansweredOrderIds: () => new Map([['order', 'unanswered']]),
}));
jest.mock('../../../../services/register-session/use-session-report', () => ({
	useSessionReport: () => ({ doc: {} }),
}));
jest.mock('../../../../services/register/use-register-binding', () => ({
	useRegisterBinding: () => ({ registers: [{ id: 'A' }] }),
}));
jest.mock('../../../../services/register/use-register-names', () => ({
	useRegisterNames: () => ({ A: 'Front' }),
}));
const mockSession = { store: { id: 1, name: 'Shop' }, site: { get$: () => of([]) } };
jest.mock('../../../../contexts/app-state', () => ({ useStoreSession: () => mockSession }));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
jest.mock('../../../../hooks/use-store-day', () => ({
	...jest.requireActual('../../../../hooks/use-store-day'),
	useStoreDay: () => ({ timezone: 'UTC' }),
	useViewedStore: () => null,
}));
jest.mock('../../../../hooks/use-locale', () => ({
	useLocale: () => ({ code: 'en-US', shortCode: 'en' }),
}));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ format: (value: number) => `$${value.toFixed(2)}` }),
}));
jest.mock('../../hooks/use-payment-methods', () => ({
	usePaymentMethods: () => ({ byId: new Map() }),
}));
jest.mock('../../hooks/use-rest-http-client', () => ({ useRestHttpClient: () => ({}) }));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
jest.mock('@wcpos/components/table', () => ({ TABLE_HEAD_TEXT: 'text-muted-foreground' }));
jest.mock('@wcpos/components/dialog', () => ({
	...jest.requireActual('@wcpos/components/dialog'),
	DialogDescription: jest.requireActual('react-native').Text,
}));
jest.mock('@wcpos/components/toast', () => ({ Toast: { show: jest.fn() } }));
jest.mock('@wcpos/components/select', () => ({}));
jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
jest.mock('./register-count', () => ({ RegisterCount: () => null }));
jest.mock('./release-closure-dialog', () => ({ ReleaseClosureDialog: () => null }));
jest.mock('./movement-sheet', () => ({ MovementSheet: () => null }));
jest.mock('../../reports/closures/recount-sheet', () => ({ RecountSheet: () => null }));
jest.mock('../../receipt/print-sheet', () => ({ PrintSheet: () => null }));
jest.mock('../../receipt/receipt-body', () => ({ ReceiptBody: () => null }));

const mockDocument = jest.fn((options: { localReport: Record<string, unknown> }) => ({
	receiptData: options.localReport,
	serverReceiptData: null,
	isOffline: true,
	templates: [],
	allPrinters: [],
}));
jest.mock('../../receipt/use-receipt-document', () => ({
	useReceiptDocument: (options: { localReport: Record<string, unknown> }) => mockDocument(options),
}));

it('opens a held closure from the register with its figures on screen and on the slip', async () => {
	const storeDB = await createRxDatabase({
		name: 'registerpanelclosure',
		storage: getRxStorageMemory(),
		multiInstance: false,
	});
	try {
		const { closures } = await storeDB.addCollections({
			closures: { schema: closuresLiteral, autoMigrate: false },
		});
		const row: ClosureRow = {
			id: 'c',
			session_id: 's',
			register_id: 'A',
			number: 1,
			opened_at: '2026-10-28T13:05:00.000Z',
			closed_at: '2026-10-28T18:00:00.000Z',
			till_expected: { cash: '101.0900' },
			expected: { cash: '101.0900' },
			counted: { cash: '101.0900' },
			variance: { cash: '0.0000' },
			period_sales_total: '101.0900',
			period_refunds_total: '0',
			perpetual_sales_total: '101.0900',
			perpetual_refunds_total: '0',
			unsynced_count: 1,
			unsynced_total: '101.0900',
			software_version: '1',
			breakdowns: {
				incomplete: {
					reason: 'payment',
					order_ids: [],
					refund_ids: [],
					ledger_row_ids: [],
					tries: 0,
					next_try_at: null,
					final: false,
				},
			},
			order_ids: ['order'],
			movement_ids: [],
			sync_status: 'pending',
			sync_attempts: 0,
			print_count: 0,
			closed_by: 8,
		};
		await closures.insert(row);
		const documents = await firstValueFrom(
			observeRegisterClosures(storeDB, row.register_id).pipe(filter((rows) => rows !== null))
		);
		mockLastClosure = documents[0];
		const { unmount } = render(<RegisterPanel open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('register-panel-closure-waiting').textContent).toBe(
			'Waiting for the store to confirm a payment. It sends by itself, or a manager can release it.'
		);
		expect(screen.queryByTestId('register-panel-release-closure')).toBeNull();
		fireEvent.click(screen.getByTestId('register-panel-open-closure'));
		expect(screen.getByTestId('closure-figure-counted').textContent).toBe('$101.09');
		expect(screen.getByTestId('closure-figure-expected').textContent).toBe('$101.09');
		expect(mockDocument.mock.lastCall?.[0]).toMatchObject({
			localReport: {
				closure: {
					tenders: [{ name: 'cash', expected: '101.0900', counted: '101.0900' }],
				},
			},
			documentLine: 'These figures are not final: the store has not confirmed a payment yet.',
		});
		unmount();
	} finally {
		await storeDB.remove();
	}
});
