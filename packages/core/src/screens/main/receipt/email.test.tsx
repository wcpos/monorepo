/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import type { EngineRecord } from '@wcpos/query';
import { ORDER_EMAIL_NO_RECIPIENT, type ReceiptEmailRow } from '@wcpos/query/receipt-email-queue';

import { EmailForm } from './email';

const mockPost = jest.fn();
const mockToast = jest.fn();
const mockLoggerError = jest.fn();
const mockLoggerWarn = jest.fn();
const mockLoggerSuccess = jest.fn();
let onlineStatus = 'online-website-available';
let queueRows: ReceiptEmailRow[] = [];
let queueCollection: unknown = null;

type Kids = { children?: React.ReactNode };
type PressProps = Kids & { testID?: string; disabled?: boolean; onPress?: () => void };

/** A collection stand-in with the two methods `enqueueReceiptEmail` uses. */
function createQueue() {
	return {
		insert: jest.fn(async (row: ReceiptEmailRow) => {
			queueRows.push(row);
			return row;
		}),
		find: () => ({
			exec: async () => queueRows.filter((row) => row.status === 'pending'),
		}),
	};
}

const mockCloseDialog = jest.fn();
jest.mock('@wcpos/components/dialog', () => ({
	useDialog: () => ({ open: true, close: () => mockCloseDialog(false) }),
	DialogBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
	DialogAction: ({ children, testID, onPress }: PressProps) => (
		<button data-testid={testID} onClick={onPress} type="button">
			{children}
		</button>
	),
	DialogClose: ({ children }: Kids) => <span>{children}</span>,
	DialogFooter: jest.requireActual('../../../../jest/footer.test-utils').DialogFooter,
}));
// The fields are bound to the real form, so a test can type, toggle and read a field error.
jest.mock('@wcpos/components/form', () => {
	const { useController } = jest.requireActual<typeof import('react-hook-form')>('react-hook-form');
	type Field = {
		label?: string;
		name: string;
		value: unknown;
		onChange: (value: unknown) => void;
		ref?: React.Ref<HTMLInputElement>;
		description?: string;
		disabled?: boolean;
	};
	return {
		Form: ({ children }: Kids) => <>{children}</>,
		FormField: ({
			render,
			control,
			name,
		}: {
			render: (arg: { field: Record<string, unknown> }) => React.ReactElement;
			control: never;
			name: string;
		}) => {
			const { field, fieldState } = useController({ control, name });
			return (
				<>
					{render({ field: field as never })}
					{fieldState.error ? (
						<span data-testid={`field-error-${name}`}>{fieldState.error.message}</span>
					) : null}
				</>
			);
		},
		FormInput: ({ label, name, value, onChange, ref, description }: Field) => (
			<label>
				<span>{label}</span>
				<input
					data-testid={`field-${name}`}
					ref={ref}
					value={String(value ?? '')}
					onChange={(event) => onChange(event.target.value)}
				/>
				{description ? <span data-testid={`field-help-${name}`}>{description}</span> : null}
			</label>
		),
		FormSwitch: ({ label, name, value, onChange, disabled }: Field) => (
			<label>
				<span>{label}</span>
				<input
					type="checkbox"
					data-testid={`field-${name}`}
					checked={!!value}
					disabled={!!disabled}
					onChange={(event) => onChange(event.target.checked)}
				/>
			</label>
		),
	};
});
let mockCanViewCustomerDetails = true;
jest.mock('../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ caps: { canViewCustomerDetails: mockCanViewCustomerDetails } }),
}));
jest.mock('@wcpos/components/text', () => ({
	Text: ({ children, testID }: PressProps) => <span data-testid={testID}>{children}</span>,
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children }: Kids) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/toast', () => ({ Toast: { show: (a: unknown) => mockToast(a) } }));
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: onlineStatus }),
}));
jest.mock('@wcpos/query', () => ({
	...jest.requireActual('@wcpos/query'),
	useRecordField: (
		record: EngineRecord<'orders'>,
		select: (record: EngineRecord<'orders'>) => unknown
	) => select(record),
}));
jest.mock('@wcpos/utils/logger', () => ({
	getErrorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	// Lazy wrappers: `getLogger` runs at module load, before the mock consts above
	// are initialized.
	getLogger: () => ({
		info: () => undefined,
		debug: () => undefined,
		warn: (...args: unknown[]) => mockLoggerWarn(...args),
		error: (...args: unknown[]) => mockLoggerError(...args),
		success: (...args: unknown[]) => mockLoggerSuccess(...args),
	}),
}));
jest.mock('../components/form-errors', () => ({ FormErrors: () => null }));
jest.mock('../hooks/use-rest-http-client', () => ({
	useRestHttpClient: () => ({ post: mockPost }),
}));
jest.mock('../../../contexts/app-state', () => ({
	useAppState: () => ({
		storeDB: queueCollection
			? { collections: { receipt_email_queue: queueCollection } }
			: undefined,
	}),
}));
jest.mock('../../../contexts/translations', () => {
	const { createTestT } = jest.requireActual<typeof import('../../../../jest/translate')>(
		'../../../../jest/translate'
	);
	return { useT: () => createTestT() };
});

const order = {
	payload: {
		id: 42,
		number: '1042',
		billing: { email: 'customer@example.com' },
	},
} as unknown as EngineRecord<'orders'>;

const send = async () => {
	await act(async () => {
		fireEvent.click(screen.getByTestId('receipt-email-send'));
	});
};

beforeEach(() => {
	jest.clearAllMocks();
	queueRows = [];
	queueCollection = createQueue();
	onlineStatus = 'online-website-available';
	mockCanViewCustomerDetails = true;
});

describe('EmailForm', () => {
	it('queues the email and posts nothing when the till is offline', async () => {
		onlineStatus = 'offline';
		render(<EmailForm order={order} />);

		expect(screen.getByTestId('receipt-email-offline-notice')).toBeTruthy();
		await send();

		expect(mockPost).not.toHaveBeenCalled();
		expect(queueRows).toHaveLength(1);
		expect(queueRows[0]).toMatchObject({
			orderId: 42,
			orderNumber: '1042',
			email: 'customer@example.com',
			status: 'pending',
			attempts: 0,
		});
		expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
		// Queued is a kept promise: the dialog's job is done.
		expect(mockCloseDialog).toHaveBeenCalledTimes(1);
	});

	it('queues when the store is unreachable even though the device has a network', async () => {
		onlineStatus = 'online-website-unavailable';
		render(<EmailForm order={order} />);
		await send();

		expect(mockPost).not.toHaveBeenCalled();
		expect(queueRows).toHaveLength(1);
		expect(mockCloseDialog).toHaveBeenCalledTimes(1);
	});

	// ADR 0040 Decided 1 rule 1: the store has not heard the sale, so the email queues as offline.
	it('queues while the sale awaits the store, though the till is online', async () => {
		render(<EmailForm order={order} localOnly />);
		await send();

		expect(mockPost).not.toHaveBeenCalled();
		expect(queueRows).toHaveLength(1);
		expect(mockCloseDialog).toHaveBeenCalledTimes(1);
	});

	it('posts straight away when online and reports success', async () => {
		mockPost.mockResolvedValue({ data: { success: true } });
		render(<EmailForm order={order} />);
		await send();

		expect(mockPost).toHaveBeenCalledWith('/orders/42/email', {
			email: 'customer@example.com',
			save_to: '',
		});
		expect(queueRows).toHaveLength(0);
		expect(mockLoggerSuccess).toHaveBeenCalled();
		expect(mockLoggerSuccess).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ context: expect.objectContaining({ hasRecipient: true }) })
		);
		expect(JSON.stringify(mockLoggerSuccess.mock.calls)).not.toContain('customer@example.com');
		// The merchant on 1.11.6 found the dialog still open after every Send.
		expect(mockCloseDialog).toHaveBeenCalledTimes(1);
	});

	it('queues an online send that failed on the connection', async () => {
		mockPost.mockRejectedValue(
			Object.assign(new Error('Network Error'), { isAxiosError: true, code: 'ERR_NETWORK' })
		);
		render(<EmailForm order={order} />);
		await send();

		expect(queueRows).toHaveLength(1);
		expect(queueRows[0]).toMatchObject({
			attempts: 1,
			lastError: 'Network Error',
			lastErrorCode: 'ERR_NETWORK',
		});
		expect(Date.parse(queueRows[0].nextAttemptAt ?? '')).toBeGreaterThan(
			Date.parse(queueRows[0].lastAttemptAt ?? '')
		);
		expect(mockLoggerError).not.toHaveBeenCalled();
		expect(mockCloseDialog).toHaveBeenCalledTimes(1);
	});

	it('surfaces a rejected address immediately instead of queuing it', async () => {
		mockPost.mockRejectedValue(
			Object.assign(new Error('Invalid email address.'), {
				isAxiosError: true,
				response: { status: 400, data: { message: 'Invalid email address.' } },
				wpMessage: 'Invalid email address.',
			})
		);
		render(<EmailForm order={order} />);
		await send();

		expect(queueRows).toHaveLength(0);
		expect(mockLoggerError).toHaveBeenCalledWith(
			'Failed to send receipt email',
			expect.objectContaining({
				showToast: true,
				context: expect.objectContaining({ hasRecipient: true }),
			})
		);
		expect(JSON.stringify(mockLoggerError.mock.calls)).not.toContain('customer@example.com');
		// A failure keeps the dialog open so the address can be corrected.
		expect(mockCloseDialog).not.toHaveBeenCalled();
	});

	it('surfaces a 200 that did not send, rather than promising to retry it', async () => {
		mockPost.mockResolvedValue({ data: { success: false, message: 'No template configured.' } });
		render(<EmailForm order={order} />);
		await send();

		expect(queueRows).toHaveLength(0);
		expect(mockLoggerError).toHaveBeenCalled();
		expect(mockCloseDialog).not.toHaveBeenCalled();
	});

	it('falls back to surfacing the error when there is no queue to write to', async () => {
		queueCollection = null;
		onlineStatus = 'offline';
		mockPost.mockRejectedValue(
			Object.assign(new Error('No internet connection'), {
				isPreFlightBlocked: true,
				blockCode: 'preflight-offline',
			})
		);
		render(<EmailForm order={order} />);
		await send();

		expect(mockLoggerError).not.toHaveBeenCalled();
		expect(mockLoggerWarn).toHaveBeenCalledWith(
			'Failed to send receipt email',
			expect.objectContaining({
				code: 'PRINT311',
				context: expect.objectContaining({
					blockCode: 'preflight-offline',
				}),
			})
		);
	});
});

describe('EmailForm without contact details (roadmap#633)', () => {
	// The store withholds the billing email from this cashier.
	const withheld = {
		payload: { id: 42, number: '1042', billing: { first_name: 'Ada' } },
	} as unknown as EngineRecord<'orders'>;
	const noRecipient = () =>
		Object.assign(new Error('No email on file.'), {
			isAxiosError: true,
			response: { status: 422, data: {} },
			wpServerCode: ORDER_EMAIL_NO_RECIPIENT,
		});
	const type = (value: string) =>
		act(async () => {
			fireEvent.change(screen.getByTestId('field-email'), { target: { value } });
		});

	beforeEach(() => {
		mockCanViewCustomerDetails = false;
	});

	it('without contact details, a blank address posts {} and reports success', async () => {
		mockPost.mockResolvedValue({ data: { success: true } });
		render(<EmailForm order={withheld} />);
		expect(screen.getByTestId('field-help-email').textContent).toBe(
			"Leave blank to send it to the customer's email on file."
		);
		await send();

		expect(mockPost).toHaveBeenCalledWith('/orders/42/email', {});
		expect(mockLoggerSuccess).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ context: expect.objectContaining({ hasRecipient: false }) })
		);
		expect(mockCloseDialog).toHaveBeenCalledTimes(1);
	});

	it('without contact details, a typed address posts it, with save_to billing when the switch is on', async () => {
		mockPost.mockResolvedValue({ data: { success: true } });
		render(<EmailForm order={withheld} />);
		await type('ada@example.com');
		await act(async () => {
			fireEvent.click(screen.getByTestId('field-saveEmail'));
		});
		await send();

		expect(mockPost).toHaveBeenCalledWith('/orders/42/email', {
			email: 'ada@example.com',
			save_to: 'billing',
		});
	});

	it('without contact details, the save switch is disabled while the address is blank', async () => {
		render(<EmailForm order={withheld} />);
		expect((screen.getByTestId('field-saveEmail') as HTMLInputElement).disabled).toBe(true);
		await type('ada@example.com');
		expect((screen.getByTestId('field-saveEmail') as HTMLInputElement).disabled).toBe(false);
		await type('  ');
		expect((screen.getByTestId('field-saveEmail') as HTMLInputElement).disabled).toBe(true);
	});

	it('a no-recipient 422 keeps the dialog open, asks for an address under the field, and shows no error toast', async () => {
		mockPost.mockRejectedValue(noRecipient());
		render(<EmailForm order={withheld} />);
		await send();

		expect(mockCloseDialog).not.toHaveBeenCalled();
		expect(queueRows).toHaveLength(0);
		expect(screen.getByTestId('field-error-email').textContent).toBe(
			'No email on file for this customer. Type one to send the receipt.'
		);
		expect(document.activeElement).toBe(screen.getByTestId('field-email'));
		expect(mockLoggerError).not.toHaveBeenCalled();
		expect(mockLoggerWarn).toHaveBeenCalledWith(
			'Failed to send receipt email',
			expect.objectContaining({
				showToast: false,
				context: expect.objectContaining({ serverCode: ORDER_EMAIL_NO_RECIPIENT, status: 422 }),
			})
		);
	});

	it('after a no-recipient 422, sending a typed address posts email', async () => {
		mockPost
			.mockRejectedValueOnce(noRecipient())
			.mockResolvedValueOnce({ data: { success: true } });
		render(<EmailForm order={withheld} />);
		await send();
		await type('ada@example.com');
		await send();

		expect(mockPost).toHaveBeenLastCalledWith('/orders/42/email', {
			email: 'ada@example.com',
			save_to: '',
		});
		expect(mockCloseDialog).toHaveBeenCalledTimes(1);
	});

	it('without contact details, offline with a blank address queues a row with an empty email', async () => {
		onlineStatus = 'offline';
		render(<EmailForm order={withheld} />);
		await send();

		expect(mockPost).not.toHaveBeenCalled();
		expect(queueRows).toHaveLength(1);
		expect(queueRows[0]).toMatchObject({ orderId: 42, email: '', saveTo: '', status: 'pending' });
		expect(mockCloseDialog).toHaveBeenCalledTimes(1);
	});

	it('a cashier with every permission sees no change: a blank address is refused and the post carries email and save_to', async () => {
		mockCanViewCustomerDetails = true;
		mockPost.mockResolvedValue({ data: { success: true } });
		render(<EmailForm order={withheld} />);
		expect(screen.queryByTestId('field-help-email')).toBeNull();
		expect((screen.getByTestId('field-saveEmail') as HTMLInputElement).disabled).toBe(false);
		await send();
		expect(mockPost).not.toHaveBeenCalled();
		expect(screen.getByTestId('field-error-email')).toBeTruthy();

		await type('ada@example.com');
		await send();
		expect(mockPost).toHaveBeenCalledWith('/orders/42/email', {
			email: 'ada@example.com',
			save_to: '',
		});
	});
});
