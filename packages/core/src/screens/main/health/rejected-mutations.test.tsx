/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { act, fireEvent, render } from '@testing-library/react';

import { RejectedMutationsPanel } from './rejected-mutations';

import type { RejectedMutation } from './use-rejected-mutations';

const mockResolveConflict = jest.fn(async () => undefined);
const mockToast = jest.fn();
let rows: RejectedMutation[] = [];

type Kids = { children?: React.ReactNode };
type PressProps = Kids & { testID?: string; disabled?: boolean; onPress?: () => void };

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
// Mirrors the real Text: `decodeHtml` runs the same html-entities decode, so a
// panel that forgets the prop renders the raw entity here exactly as it would on
// a till. A mock that swallowed the prop would make the entity test unfailable.
// Badge reads the real TextClassContext, which this file's Text mock does not provide.
jest.mock('@wcpos/components/badge', () => ({
	Badge: ({ children, testID }: { children?: React.ReactNode; testID?: string }) => (
		<span data-testid={testID}>{children}</span>
	),
}));
jest.mock('@wcpos/components/text', () => {
	const { decode } = jest.requireActual('html-entities');
	return {
		Text: ({ children, decodeHtml }: Kids & { decodeHtml?: boolean }) => (
			<span>{decodeHtml && typeof children === 'string' ? decode(children) : children}</span>
		),
	};
});
jest.mock('@wcpos/components/toast', () => ({ Toast: { show: (a: unknown) => mockToast(a) } }));
// The real currency formatter runs against a USD store, so the row shows what an
// order list would show for the same total.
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
	getLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock('../../../contexts/translations', () => {
	const { createTestT } = jest.requireActual<typeof import('../../../../jest/translate')>(
		'../../../../jest/translate'
	);
	return { useT: () => createTestT() };
});
jest.mock('./use-relative-time', () => ({
	useNowMs: () => 1_767_225_600_000,
	useRelativeTime: () => () => '2 months ago',
}));
let readError = false;
jest.mock('./use-rejected-mutations', () => ({
	useRejectedMutations: () => ({ rows, readError }),
}));

function row(over: Partial<RejectedMutation> = {}): RejectedMutation {
	return {
		mutationId: 'm-1',
		collectionName: 'orders',
		recordId: '22222222-2222-4222-8222-222222222222',
		operation: 'create',
		label: '#1042',
		total: '25.00',
		reason: 'rest_invalid_email',
		message: 'Invalid parameter(s): billing',
		status: 400,
		rejectedAt: '2026-01-05T00:00:01.000Z',
		requeueCount: 0,
		residentMissing: false,
		destroysRecord: false,
		mayDestroyRecord: false,
		residentUnknown: false,
		...over,
	};
}

/** Click + flush the state updates the async resolution schedules. */
async function press(element: HTMLElement): Promise<void> {
	await act(async () => {
		fireEvent.click(element);
	});
}

describe('RejectedMutationsPanel', () => {
	beforeEach(() => {
		rows = [row()];
		readError = false;
		mockResolveConflict.mockClear();
		mockToast.mockClear();
	});

	it('renders nothing when there are no dead letters', () => {
		rows = [];

		expect(render(<RejectedMutationsPanel />).queryByTestId('db-rejected')).toBeNull();
	});

	it('tells the cashier when recovery data could not be read — never a silent empty panel', () => {
		rows = [];
		readError = true;

		const { getByTestId, queryByTestId } = render(<RejectedMutationsPanel />);
		// A read failure may be hiding sales that exist only on this device; rendering
		// it as "no rejected sales" is the one thing this panel must never do
		// (cashier-full-information ruling, 2026-08-07).
		expect(getByTestId('db-rejected-read-error')).toBeTruthy();
		expect(queryByTestId('db-rejected')).toBeNull();
	});

	it("names the record and states the server's own verdict", () => {
		const { getByTestId } = render(<RejectedMutationsPanel />);

		const listed = getByTestId('db-rejected-row-m-1');
		expect(listed.textContent).toContain('#1042 · $25.00');
		expect(listed.textContent).toContain(
			'400 · rest_invalid_email · Invalid parameter(s): billing'
		);
		expect(listed.textContent).toContain('refused 2 months ago');
	});

	it('shows a stored six-decimal total as money, never the raw string', () => {
		// dev-pro 2026-12-24: a POS order refused for an expired coupon listed as
		// "Orders · #382859 · 9.000000".
		rows = [row({ label: '#382859', total: '9.000000' })];

		const listed = render(<RejectedMutationsPanel />).getByTestId('db-rejected-row-m-1');

		expect(listed.textContent).toContain('#382859 · $9.00');
		expect(listed.textContent).not.toContain('9.000000');
	});

	it("reads the server's sentence as prose, not as HTML entities", () => {
		// Verbatim from a French store refusing a POS order delete: WordPress bakes
		// entities into its own REST error copy, so the raw string carries `&rsquo;`
		// where the cashier should see an apostrophe.
		rows = [
			row({
				status: 403,
				reason: 'woocommerce_rest_cannot_delete',
				message:
					'D&eacute;sol&eacute;, vous n&rsquo;&ecirc;tes pas autoris&eacute; &agrave; supprimer cette ressource.',
			}),
		];

		const { getByTestId } = render(<RejectedMutationsPanel />);

		const listed = getByTestId('db-rejected-row-m-1');
		expect(listed.textContent).toContain(
			'403 · woocommerce_rest_cannot_delete · Désolé, vous n’êtes pas autorisé à supprimer cette ressource.'
		);
		expect(listed.textContent).not.toContain('&rsquo;');
	});

	it('requeues a row through the rebuild resolution — no confirm, it is the safe action', async () => {
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-requeue-m-1'));

		expect(mockResolveConflict).toHaveBeenCalledWith('m-1', 'requeue-rebuilt');
	});

	it('never discards on a single press — the destructive action needs the confirm step', async () => {
		const { getByTestId, queryByTestId } = render(<RejectedMutationsPanel />);

		expect(queryByTestId('db-rejected-discard-confirm')).toBeNull();
		await press(getByTestId('db-rejected-discard-m-1'));
		expect(mockResolveConflict).not.toHaveBeenCalled();

		await press(getByTestId('db-rejected-discard-confirm'));
		expect(mockResolveConflict).toHaveBeenCalledWith('m-1', 'discard');
	});

	it('says outright that discarding a born-local record DELETES it (#832 R7b)', async () => {
		rows = [row({ destroysRecord: true })];
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-discard-m-1'));

		const confirm = getByTestId('db-rejected-discard-confirm');
		// The confirm states destruction and names the record; it must never
		// reassure the cashier that their server's version will be kept — there
		// isn't one.
		expect(document.body.textContent).toContain('permanently deletes it from this device');
		expect(document.body.textContent).toContain('never saved to your store');
		expect(document.body.textContent).toContain('#1042 · $25.00');
		expect(document.body.textContent).not.toContain('your server’s version is kept');
		expect(confirm.textContent).toContain('Delete');

		await press(confirm);
		expect(mockResolveConflict).toHaveBeenCalledWith('m-1', 'discard');
		// …and the success toast says the record is gone, not that "a change" was dropped.
		expect(mockToast).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'success', text1: 'Deleted from this device.' })
		);
	});

	it('never promises deletion for a create the SERVER may already hold', async () => {
		// `identity-ambiguous` means the uuid matched more than one server record, so
		// the engine keeps the resident. `destroysRecord` is false there, and the
		// dialog must not promise a deletion the engine will not perform.
		rows = [row({ destroysRecord: false, reason: 'identity-ambiguous', status: 409 })];
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-discard-m-1'));

		expect(document.body.textContent).not.toContain('permanently deletes it from this device');
		expect(getByTestId('db-rejected-discard-confirm').textContent).toContain('Discard');
	});

	it('states the CONDITION when deletion depends on what the server still has', async () => {
		// The engine re-fetches the server document for a non-order row and removes
		// the resident when the server 404s. The client cannot know that answer
		// without the request, so the copy must state the condition rather than
		// promise "your server's version is kept" and then delete the record.
		rows = [row({ operation: 'update', collectionName: 'products', mayDestroyRecord: true })];
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-discard-m-1'));

		expect(document.body.textContent).toContain('If your server no longer has');
		expect(document.body.textContent).toContain('also deletes it from this device');
		expect(document.body.textContent).not.toContain('permanently deletes it from this device');
	});

	it('disables discard while the resident read failed — the outcome is unknown', async () => {
		// Not `residentMissing` (a successful read finding nothing) but a FAILED
		// read: whether discard destroys the record is unknowable, so every confirm
		// we could show might describe the wrong outcome.
		rows = [row({ residentUnknown: true })];
		const { getByTestId } = render(<RejectedMutationsPanel />);

		expect((getByTestId('db-rejected-discard-m-1') as HTMLButtonElement).disabled).toBe(true);
		expect(getByTestId('db-rejected-row-m-1').textContent).toContain('couldn’t read the record');
	});

	it('keeps the non-destructive copy when the record survives the discard', async () => {
		rows = [row({ operation: 'update' })];
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-discard-m-1'));

		expect(document.body.textContent).toContain('your server’s version is kept');
		expect(document.body.textContent).not.toContain('permanently deletes it from this device');
		expect(getByTestId('db-rejected-discard-confirm').textContent).toContain('Discard');
	});

	it('disables requeue when the record is gone — there is nothing left to rebuild from', () => {
		rows = [row({ residentMissing: true })];
		const { getByTestId } = render(<RejectedMutationsPanel />);

		expect((getByTestId('db-rejected-requeue-m-1') as HTMLButtonElement).disabled).toBe(true);
		expect((getByTestId('db-rejected-discard-m-1') as HTMLButtonElement).disabled).toBe(false);
	});

	it('shows how many recoveries a row has already survived', () => {
		rows = [row({ requeueCount: 2 })];
		const { getByTestId } = render(<RejectedMutationsPanel />);

		expect(getByTestId('db-rejected-tries-m-1').textContent).toContain('2');
	});

	it('surfaces a failed resolution instead of silently doing nothing', async () => {
		mockResolveConflict.mockRejectedValueOnce(new Error('record is no longer on this device'));
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-requeue-m-1'));

		expect(mockToast).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'error',
				text2: 'Try again. If it keeps failing, reload WCPOS.',
			})
		);
	});

	it('says "already resolved" (info, no raw uuid) for a change auto-recovery already settled', async () => {
		mockResolveConflict.mockRejectedValueOnce(
			new Error('resolveConflict: terminal mutation "m-1" not found')
		);
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-requeue-m-1'));

		expect(mockToast).toHaveBeenCalledWith({
			type: 'info',
			text1: 'Already resolved — nothing more to do.',
		});
		expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
	});

	it('says "try again in a moment" (info, no reload advice) when another change to the record is being sent', async () => {
		mockResolveConflict.mockRejectedValueOnce(
			new Error(
				'requeue: another change to orders/o-1 is being sent right now — try again in a moment'
			)
		);
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-requeue-m-1'));

		expect(mockToast).toHaveBeenCalledWith({
			type: 'info',
			text1: 'Couldn’t queue that again.',
			text2: 'The store is busy right now — try again in a moment.',
		});
		expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
	});

	it('shows follower deferral as information instead of a failure', async () => {
		const error = new Error('resolveConflict deferred');
		error.name = 'WritePlaneFollowerError';
		mockResolveConflict.mockRejectedValueOnce(error);
		const { getByTestId } = render(<RejectedMutationsPanel />);

		await press(getByTestId('db-rejected-requeue-m-1'));

		expect(mockToast).toHaveBeenCalledWith({
			type: 'info',
			text1: 'Another tab is completing this — switch to it or wait.',
		});
		expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
	});
});
