/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { defer, from } from 'rxjs';

import { Toast } from '@wcpos/components/toast';
import { getLogger } from '@wcpos/utils/logger';

import { AttentionPanel } from './attention-panel';
import { useCollectionCheck } from './use-manual-sync';

import type { StuckRecord } from '../logs/logs-logic';

const mockExec = jest.fn();
// The label observes the document; replay mockExec's answer as that stream.
const mockDoc$ = () => defer(() => from(Promise.resolve(mockExec())));
const mockSync = jest.fn();
const mockCheckCollection = jest.fn();
const mockPush = jest.fn();
const mockEngine = {
	active: jest.fn(() => ({
		database: {
			collections: {
				products: { findOne: () => ({ exec: mockExec, $: mockDoc$() }) },
				variations: { findOne: () => ({ exec: mockExec, $: mockDoc$() }) },
				customers: { findOne: () => ({ exec: mockExec, $: mockDoc$() }) },
				coupons: { findOne: () => ({ exec: mockExec, $: mockDoc$() }) },
			},
		},
	})),
	db$: () => () => undefined,
	events: () => () => undefined,
	ready: Promise.resolve(),
	sync: mockSync,
	checkCollection: mockCheckCollection,
};

let mockIsPro = true;
let mockCaps: Record<string, boolean> = {
	canEditProducts: true,
	canEditVariations: true,
	canEditCustomers: true,
	canEditCoupons: true,
};
jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));
jest.mock('../../../hooks/use-app-info', () => ({
	useAppInfo: () => ({ license: { isPro: mockIsPro } }),
}));
jest.mock('../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ caps: mockCaps }),
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
// The record label formats money with the store's currency.
jest.mock('../../../contexts/app-state', () => ({ useAppState: () => ({ store: {} }) }));
jest.mock('@wcpos/query', () => ({
	useDocField: (_doc: unknown, select: (store: Record<string, unknown>) => unknown) =>
		select({ currency: 'USD', currency_pos: 'left', price_num_decimals: 2 }),
	COLLECTION_VOCABULARY: jest.requireActual('@wcpos/query').COLLECTION_VOCABULARY,
	useQueryRuntime: () => ({ engine: mockEngine }),
}));
jest.mock('../../../contexts/translations', () => {
	const { createTestT } = jest.requireActual<typeof import('../../../../jest/translate')>(
		'../../../../jest/translate'
	);
	return { useT: () => createTestT() };
});
jest.mock('@wcpos/components/button', () => ({
	Button: ({
		children,
		testID,
		onPress,
		loading,
		disabled,
	}: {
		children: React.ReactNode;
		testID?: string;
		onPress?: () => void;
		loading?: boolean;
		disabled?: boolean;
	}) => (
		<button
			data-testid={testID}
			onClick={onPress}
			disabled={disabled || loading}
			data-loading={loading ? 'true' : 'false'}
		>
			{children}
		</button>
	),
	ButtonText: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@wcpos/components/toast', () => ({
	Toast: { show: jest.fn() },
}));
jest.mock('@wcpos/components/hstack', () => ({
	HStack: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
// Mirrors the real Text: `decodeHtml` runs the same html-entities decode, so a
// panel that forgets the prop renders the raw entity here exactly as it would on
// a till. A mock that swallowed the prop would make the entity test unfailable.
jest.mock('@wcpos/components/text', () => {
	const { decode } = jest.requireActual('html-entities');
	return {
		Text: ({ children, decodeHtml }: { children: React.ReactNode; decodeHtml?: boolean }) => (
			<span>{decodeHtml && typeof children === 'string' ? decode(children) : children}</span>
		),
	};
});
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));

const stuck = (collection: string, retryable: boolean): StuckRecord => ({
	key: `${collection}:record-uuid`,
	collection,
	recordId: 'record-uuid',
	reason: 'server rejected it',
	lastSeen: 1,
	attempts: 1,
	eventType: retryable ? 'push.error' : 'push.conflict',
	direction: 'push',
	retryable,
});

describe('AttentionPanel', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockIsPro = true;
		mockCaps = {
			canEditProducts: true,
			canEditVariations: true,
			canEditCustomers: true,
			canEditCoupons: true,
		};
	});

	it.each([
		['products', { payload: { name: 'Coffee' } }, 'Coffee'],
		['variations', { payload: { name: 'Coffee — Large' } }, 'Coffee — Large'],
		[
			'customers',
			{ payload: { first_name: 'Ada', last_name: 'Lovelace', username: 'ada' } },
			'Ada Lovelace',
		],
	] as const)('reads the %s label from the engine payload', async (collection, doc, label) => {
		mockExec.mockResolvedValue(doc);

		render(<AttentionPanel stuck={[stuck(collection, true)]} />);

		await waitFor(() =>
			expect(screen.getByTestId('db-attention-panel').textContent).toContain(label)
		);
	});

	// A pull-side row's id is the store's numeric id; only the found record's
	// uuid opens an edit screen.
	it('routes Fix record by the found uuid, not the row id', async () => {
		mockExec.mockResolvedValue({ uuid: 'coupon-uuid', payload: { code: 'SAVE10' } });

		render(
			<AttentionPanel stuck={[{ ...stuck('coupons', false), recordId: '80', direction: 'pull' }]} />
		);

		await waitFor(() => expect(screen.queryByTestId('db-attention-fix')).not.toBeNull());
		fireEvent.click(screen.getByTestId('db-attention-fix'));
		expect(mockPush).toHaveBeenCalledWith('/coupons/edit/coupon-uuid');
	});

	it('offers no Fix record before the record is found, or to a cashier who cannot edit it', async () => {
		mockExec.mockResolvedValue({ uuid: 'record-uuid', payload: { name: 'Coffee' } });
		mockCaps = { ...mockCaps, canEditProducts: false };

		render(<AttentionPanel stuck={[stuck('products', true)]} />);

		await waitFor(() =>
			expect(screen.getByTestId('db-attention-panel').textContent).toContain('Coffee')
		);
		expect(screen.queryByTestId('db-attention-fix')).toBeNull();
	});

	it('names a record it cannot read by its kind, never its raw id', async () => {
		mockExec.mockResolvedValue(null);

		render(<AttentionPanel stuck={[stuck('products', true)]} />);

		await waitFor(() =>
			expect(screen.getByTestId('db-attention-panel').textContent).toContain(
				'Product (not on this device)'
			)
		);
		expect(screen.getByTestId('db-attention-panel').textContent).not.toContain('record-u');
	});

	it('does not warn when a label read rejects after the panel unmounts', async () => {
		let rejectRead!: (error: Error) => void;
		mockExec.mockReturnValue(
			new Promise((_resolve, reject) => {
				rejectRead = reject;
			})
		);
		const { unmount } = render(<AttentionPanel stuck={[stuck('products', true)]} />);

		unmount();
		await act(async () => {
			rejectRead(new Error('scope closed'));
		});

		expect(getLogger([]).warn).not.toHaveBeenCalled();
	});

	// A pull escalation is the engine re-checking the catalogue; the record never
	// left the till, so "can't upload" was a lie a cashier would read as "my sales
	// are stranded". On 2026-08-19 a dev store showed 138 of them at once.
	it('says download, not upload, for a pull-direction record', async () => {
		mockExec.mockResolvedValue(null);

		render(<AttentionPanel stuck={[{ ...stuck('products', false), direction: 'pull' }]} />);

		const text = screen.getByTestId('db-attention-panel').textContent ?? '';
		expect(text).toContain('download');
		expect(text).not.toContain('upload');
	});

	it('says remove, not download, for a deleted pull escalation', () => {
		mockExec.mockResolvedValue(null);

		render(
			<AttentionPanel
				stuck={[{ ...stuck('products', false), direction: 'pull', status: 'deleted' }]}
			/>
		);

		const text = screen.getByTestId('db-attention-panel').textContent ?? '';
		expect(text).toContain('removed from this device');
		expect(text).not.toContain('download');
	});

	// Both halves of this line are server-supplied and both arrive HTML-encoded:
	// WordPress bakes entities into its REST error copy, and a product name is
	// stored the way the catalogue holds it.
	it('reads the record name and the server reason as prose, not as HTML entities', async () => {
		mockExec.mockResolvedValue({ payload: { name: 'Men&#8217;s T-shirt' } });

		render(
			<AttentionPanel
				stuck={[
					{
						...stuck('products', true),
						reason: 'D&eacute;sol&eacute;, vous n&rsquo;&ecirc;tes pas autoris&eacute;.',
					},
				]}
			/>
		);

		await waitFor(() =>
			expect(screen.getByTestId('db-attention-panel').textContent).toContain('Men’s T-shirt')
		);
		const text = screen.getByTestId('db-attention-panel').textContent ?? '';
		expect(text).toContain('Désolé, vous n’êtes pas autorisé.');
		expect(text).not.toContain('&rsquo;');
		expect(text).not.toContain('&#8217;');
	});

	it('still says upload for a push-direction record', () => {
		mockExec.mockResolvedValue(null);

		render(<AttentionPanel stuck={[stuck('products', true)]} />);

		expect(screen.getByTestId('db-attention-panel').textContent ?? '').toContain('upload');
	});

	/**
	 * The count has to survive plural selection. i18next picks the form from
	 * `count`, but the catalogues interpolate `{n}` — pass only `count` and every
	 * locale renders a literal "{n}" where the number belongs.
	 */
	it('substitutes the record count into the plural headline', () => {
		mockExec.mockResolvedValue(null);

		render(
			<AttentionPanel
				stuck={[stuck('products', true), stuck('variations', true), stuck('customers', true)]}
			/>
		);

		const text = screen.getByTestId('db-attention-panel').textContent ?? '';
		expect(text).toContain('3 records need attention');
		expect(text).not.toContain('{n}');
	});

	it('offers Retry for a retryable push failure', () => {
		mockExec.mockResolvedValue(null);

		render(<AttentionPanel stuck={[stuck('products', true)]} />);

		expect(screen.getByTestId('db-attention-retry')).not.toBeNull();
	});

	it('does not offer Retry for a terminal stuck record', () => {
		mockExec.mockResolvedValue(null);

		render(<AttentionPanel stuck={[stuck('products', false)]} />);

		expect(screen.queryByTestId('db-attention-retry')).toBeNull();
	});

	it('disables Retry while a per-collection check is in flight', async () => {
		mockExec.mockResolvedValue(null);
		let finish!: (report: unknown) => void;
		mockCheckCollection.mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			})
		);

		render(<AttentionPanel stuck={[stuck('products', true)]} />);
		// The check subjects are module-level, so a hook rendered beside the panel
		// drives the same in-flight state a Database row's menu item would.
		const { result } = renderHook(() => useCollectionCheck());
		act(() => {
			void result.current.check('products');
		});

		const retry = () => screen.getByTestId('db-attention-retry') as HTMLButtonElement;
		await waitFor(() => expect(retry().disabled).toBe(true));

		finish({ collection: 'products', status: 'ran' });
		await waitFor(() => expect(retry().disabled).toBe(false));
	});

	it('surfaces a failed sync report from Retry as an error toast', async () => {
		mockExec.mockResolvedValue(null);
		// engine.sync() reports failure on the returned report, it does not throw.
		mockSync.mockResolvedValue({ lane: 'all', status: 'error', error: 'HTTP 502' });

		render(<AttentionPanel stuck={[stuck('products', true)]} />);
		fireEvent.click(screen.getByTestId('db-attention-retry'));

		await waitFor(() =>
			expect(Toast.show).toHaveBeenCalledWith({
				type: 'error',
				text1: 'Couldn’t sync with the server.',
				text2: 'Check your connection and try again. Logs has the details.',
			})
		);
		expect(mockSync).toHaveBeenCalledTimes(1);
	});

	it('surfaces a skipped sync report from Retry as a warning toast', async () => {
		mockExec.mockResolvedValue(null);
		mockSync.mockResolvedValue({ lane: 'all', status: 'skipped', reason: 'offline' });

		render(<AttentionPanel stuck={[stuck('products', true)]} />);
		fireEvent.click(screen.getByTestId('db-attention-retry'));

		await waitFor(() =>
			expect(Toast.show).toHaveBeenCalledWith({
				type: 'warning',
				text1: 'Sync didn’t run.',
				text2: 'This device is offline.',
			})
		);
		expect(mockSync).toHaveBeenCalledTimes(1);
	});

	it('spins while the retry sync is in flight and stays quiet on success', async () => {
		mockExec.mockResolvedValue(null);
		let finish!: (report: unknown) => void;
		mockSync.mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			})
		);

		render(<AttentionPanel stuck={[stuck('products', true)]} />);
		const retry = () => screen.getByTestId('db-attention-retry');
		expect(retry().getAttribute('data-loading')).toBe('false');

		fireEvent.click(retry());
		await waitFor(() => expect(retry().getAttribute('data-loading')).toBe('true'));

		finish({ lane: 'all', status: 'ran' });
		await waitFor(() => expect(retry().getAttribute('data-loading')).toBe('false'));
		expect(Toast.show).not.toHaveBeenCalled();
	});
});
