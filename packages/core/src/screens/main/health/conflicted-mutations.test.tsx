/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { fireEvent, render, waitFor } from '@testing-library/react';

import { ConflictedMutationsPanel } from './conflicted-mutations';

import type { UnresolvedConflict } from './use-unresolved-conflicts';

const mockResolveConflict = jest.fn(async () => undefined);
const mockToast = jest.fn();
const mockSync = jest.fn(async () => undefined);
const mockPush = jest.fn();
let rows: UnresolvedConflict[] = [];
let readError = false;
let syncing = false;

type Kids = { children?: React.ReactNode };
type PressProps = Kids & {
	testID?: string;
	disabled?: boolean;
	onPress?: () => void;
};

// The row's destructive action lives in a ⋮ menu; render the menu flat so the item is reachable.
jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));
jest.mock('@wcpos/components/dropdown-menu', () => ({
	DropdownMenu: ({ children }: { children: React.ReactNode }) => children,
	DropdownMenuContent: ({ children }: { children: React.ReactNode }) => children,
	DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => children,
	DropdownMenuItem: ({
		children,
		onPress,
		testID,
		disabled,
	}: {
		children: React.ReactNode;
		onPress?: () => void;
		testID?: string;
		disabled?: boolean;
	}) => (
		<button data-testid={testID} onClick={onPress} disabled={disabled}>
			{children}
		</button>
	),
}));
jest.mock('@wcpos/components/icon-button', () => ({
	IconButton: ({ testID }: { testID?: string }) => <button data-testid={testID} />,
}));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('@wcpos/components/alert-dialog', () => {
	function Passthrough({ children }: Kids) {
		return <>{children}</>;
	}
	return {
		// Only render the dialog's contents when it is actually open, so a test that
		// presses "confirm" without opening it would fail.
		AlertDialog: ({ children, open }: Kids & { open?: boolean }) => (open ? <>{children}</> : null),
		AlertDialogContent: Passthrough,
		AlertDialogDescription: Passthrough,
		AlertDialogFooter: jest.requireActual('../../../../jest/footer.test-utils').AlertDialogFooter,
		AlertDialogHeader: Passthrough,
		AlertDialogTitle: Passthrough,
	};
});
jest.mock('@wcpos/components/button', () => ({
	Button: ({ children, testID, disabled, onPress }: PressProps) => (
		<button data-testid={testID} disabled={disabled} onClick={onPress}>
			{children}
		</button>
	),
	ButtonText: ({ children }: Kids) => <>{children}</>,
}));
jest.mock('@wcpos/components/hstack', () => ({
	HStack: ({ children, testID }: PressProps) => <div data-testid={testID}>{children}</div>,
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children, testID }: PressProps) => <div data-testid={testID}>{children}</div>,
}));
// Badge reads the real TextClassContext, which this file's Text mock does not provide.
jest.mock('@wcpos/components/badge', () => ({
	Badge: ({ children, testID }: { children?: React.ReactNode; testID?: string }) => (
		<span data-testid={testID}>{children}</span>
	),
}));
jest.mock('@wcpos/components/text', () => ({
	Text: ({ children }: Kids) => <span>{children}</span>,
}));
jest.mock('@wcpos/components/toast', () => ({
	Toast: { show: (a: unknown) => mockToast(a) },
}));
let mockIsPro = true;
let mockCaps: Record<string, boolean> = {
	canEditProducts: true,
	canEditVariations: true,
	canEditCustomers: true,
	canEditCoupons: true,
};
jest.mock('../../../hooks/use-app-info', () => ({
	useAppInfo: () => ({ license: { isPro: mockIsPro } }),
}));
jest.mock('../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ caps: mockCaps }),
}));
jest.mock('expo-router', () => ({
	useRouter: () => ({ push: mockPush }),
}));
// The real currency formatter runs against a USD store.
const mockStore = {
	currency: 'USD',
	currency_pos: 'left',
	price_decimal_sep: '.',
	price_thousand_sep: ',',
	price_num_decimals: 2,
};
jest.mock('../../../contexts/app-state', () => ({ useAppState: () => ({ store: {} }) }));
jest.mock('@wcpos/query', () => ({
	COLLECTION_VOCABULARY: jest.requireActual('@wcpos/query').COLLECTION_VOCABULARY,
	useDocField: (_doc: unknown, select: (store: typeof mockStore) => unknown) => select(mockStore),
	useQueryRuntime: () => ({ engine: { resolveConflict: mockResolveConflict } }),
}));
jest.mock('@wcpos/utils/logger', () => ({
	getErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	getLogger: () => ({
		info: jest.fn(),
		warn: jest.fn(),
		error: jest.fn(),
		debug: jest.fn(),
	}),
}));
jest.mock('../../../contexts/translations', () => {
	const { createTestT } = jest.requireActual<typeof import('../../../../jest/translate')>(
		'../../../../jest/translate'
	);
	return { useT: () => createTestT() };
});
jest.mock('./use-relative-time', () => ({
	useNowMs: () => 1_767_225_600_000,
	useRelativeTime: () => () => '2 minutes ago',
}));
jest.mock('./use-manual-sync', () => ({
	useManualSync: () => ({ syncing, sync: mockSync }),
}));
jest.mock('./use-unresolved-conflicts', () => ({
	useUnresolvedConflicts: () => ({ rows, readError }),
}));

function row(over: Partial<UnresolvedConflict> = {}): UnresolvedConflict {
	return {
		mutationId: 'm-1',
		collectionName: 'products',
		recordId: '8752430f-d36b-4e81-ac7e-36df56a71d1d',
		operation: 'update',
		label: 'Aether Gym Pant',
		total: null,
		queuedAt: '2026-08-14T16:30:00.000Z',
		status: 'conflicted',
		destroysRecord: false,
		mayDestroyRecord: false,
		residentUnknown: false,
		...over,
	};
}

describe('ConflictedMutationsPanel', () => {
	beforeEach(() => {
		rows = [];
		readError = false;
		syncing = false;
		mockResolveConflict.mockReset();
		mockResolveConflict.mockImplementation(async () => undefined);
		mockToast.mockReset();
		mockSync.mockReset();
		mockPush.mockReset();
	});

	it('renders nothing when there are no parked rows', () => {
		const { container } = render(<ConflictedMutationsPanel />);
		expect(container.firstChild).toBeNull();
	});

	it('names the record — never an anonymous count', () => {
		rows = [row()];
		const { getByTestId } = render(<ConflictedMutationsPanel />);
		expect(getByTestId('db-conflicted-row-m-1').textContent).toContain('Aether Gym Pant');
	});

	it('Send again resolves retry-with-server-base and kicks a drain', async () => {
		rows = [row()];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-resend-m-1'));

		await waitFor(() =>
			expect(mockResolveConflict).toHaveBeenCalledWith('m-1', 'retry-with-server-base')
		);
		await waitFor(() => expect(mockSync).toHaveBeenCalled());
		expect(mockToast).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'success',
				text1: 'Queued to send again.',
			})
		);
	});

	it('Use server version discards only after the confirm', async () => {
		rows = [row()];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-discard-m-1'));
		expect(mockResolveConflict).not.toHaveBeenCalled();

		fireEvent.click(getByTestId('db-conflicted-discard-confirm'));

		await waitFor(() => expect(mockResolveConflict).toHaveBeenCalledWith('m-1', 'discard'));
		// Accepting the server's copy queues no push — a drain kick would imply one.
		expect(mockSync).not.toHaveBeenCalled();
	});

	it("shows a parked order's stored six-decimal total as money", () => {
		rows = [row({ collectionName: 'orders', label: '#382859', total: '9.000000' })];

		render(<ConflictedMutationsPanel />);

		expect(document.body.textContent).toContain('#382859 · $9.00');
		expect(document.body.textContent).not.toContain('9.000000');
	});

	it('warns that discarding an unidentified create deletes its only local copy', async () => {
		rows = [
			row({
				collectionName: 'orders',
				operation: 'create',
				label: '#1042',
				total: '25.00',
				destroysRecord: true,
			}),
		];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-discard-m-1'));

		expect(document.body.textContent).toContain('Delete this local copy?');
		expect(document.body.textContent).toContain('permanently deletes its local copy');
		expect(document.body.textContent).not.toContain("your store's version is restored");
		fireEvent.click(getByTestId('db-conflicted-discard-confirm'));
		await waitFor(() => expect(mockResolveConflict).toHaveBeenCalledWith('m-1', 'discard'));
		expect(mockToast).toHaveBeenCalledWith(
			expect.objectContaining({ text1: 'Deleted the local copy.' })
		);
	});

	it('states that a non-order discard may delete the resident after a server 404', () => {
		rows = [row({ mayDestroyRecord: true })];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-discard-m-1'));

		expect(document.body.textContent).toContain('If your store no longer has');
		expect(document.body.textContent).toContain('also deletes it from this device');
	});

	it('disables discard when the resident read leaves its outcome unknown', () => {
		rows = [row({ residentUnknown: true })];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		expect((getByTestId('db-conflicted-discard-m-1') as HTMLButtonElement).disabled).toBe(true);
		expect(getByTestId('db-conflicted-row-m-1').textContent).toContain(
			'what discarding would do to it is unknown'
		);
	});

	it('uses revision-less copy when the server did not report a newer version', () => {
		rows = [row({ status: 'needs-revision' })];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		expect(getByTestId('db-conflicted-callout').textContent).toContain(
			'your store asked for a current version'
		);
		expect(getByTestId('db-conflicted-row-m-1').textContent).toContain(
			'could not verify which version is newer'
		);
		expect(getByTestId('db-conflicted-row-m-1').textContent).toContain('Discard device change');
		fireEvent.click(getByTestId('db-conflicted-discard-m-1'));
		expect(document.body.textContent).toContain('does not claim which version is newer');
		expect(document.body.textContent).not.toContain("your store's version is restored");
	});

	it('disables Send again while another manual sync is active', () => {
		syncing = true;
		rows = [row()];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		const resend = getByTestId('db-conflicted-resend-m-1');
		expect((resend as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(resend);
		expect(mockResolveConflict).not.toHaveBeenCalled();
	});

	it('resending a delete demands its own confirm', async () => {
		rows = [row({ operation: 'delete' })];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-resend-m-1'));
		expect(mockResolveConflict).not.toHaveBeenCalled();

		fireEvent.click(getByTestId('db-conflicted-resend-delete-confirm'));

		await waitFor(() =>
			expect(mockResolveConflict).toHaveBeenCalledWith('m-1', 'retry-with-server-base')
		);
	});

	it('a follower tab is told to defer, not shown a failure', async () => {
		rows = [row()];
		const error = new Error('not the leader');
		error.name = 'WritePlaneFollowerError';
		mockResolveConflict.mockRejectedValueOnce(error);
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-resend-m-1'));

		await waitFor(() =>
			expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'info' }))
		);
		expect(mockSync).not.toHaveBeenCalled();
	});

	it('a failed resolution surfaces as an error toast and the row stays', async () => {
		rows = [row()];
		mockResolveConflict.mockRejectedValueOnce(new Error('storage fault'));
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-resend-m-1'));

		await waitFor(() =>
			expect(mockToast).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'error',
					text2: 'Try again. If it keeps failing, reload WCPOS.',
				})
			)
		);
		expect(getByTestId('db-conflicted-row-m-1')).toBeTruthy();
	});

	it('says another window is resolving it (info, no row) when the claim is held elsewhere', async () => {
		rows = [row()];
		mockResolveConflict.mockRejectedValueOnce(
			new Error('resolveConflict: another window is resolving "m-1" right now — try again')
		);
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-resend-m-1'));

		await waitFor(() =>
			expect(mockToast).toHaveBeenCalledWith({
				type: 'info',
				text1: 'Another window is resolving this change right now.',
			})
		);
	});

	it('Open record routes to the collection edit surface', () => {
		rows = [row()];
		const { getByTestId } = render(<ConflictedMutationsPanel />);

		fireEvent.click(getByTestId('db-conflicted-open-m-1'));

		expect(mockPush).toHaveBeenCalledWith(
			'/(app)/(drawer)/products/(modals)/edit/product/8752430f-d36b-4e81-ac7e-36df56a71d1d'
		);
	});

	it('"cannot read held changes" never renders as "no held changes"', () => {
		readError = true;
		const { getByTestId } = render(<ConflictedMutationsPanel />);
		expect(getByTestId('db-conflicted-read-error')).toBeTruthy();
	});
});
