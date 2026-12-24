/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { CartFoot } from './foot';
import { OrderSheet } from './order-sheet';
import * as syncOrder from '../../hooks/use-sync-order';
import * as voidOrder from '../hooks/use-void-order';

const mockSequence: string[] = [];
const mockOrder = {
	uuid: 'order-1',
	payload: { id: 1 },
	getLatest: () => ({ toMutableJSON: () => ({ payload: { id: 1 } }) }),
};
const mockDelete = jest.fn(async () => {
	mockSequence.push('void');
	return { annihilated: true };
});
const mockPush = jest.fn().mockResolvedValue(undefined);
const mockGuard = jest.fn(() => {
	mockSequence.push('guard');
	return false;
});

jest.mock('../checkout/payments/stored-value/use-return-stored-value-sales', () => ({
	useReturnStoredValueSales: () => async () => ({ kind: 'clear', lineIds: [] }),
	withoutReturnedLines: (payload: unknown) => payload,
}));
// Every permission held: this suite tests the controls, not their gates (roadmap#627).
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: new Proxy({}, { get: () => true }) }),
}));
jest.mock('../hooks/use-action-context', () => ({
	useActionContext: () => ({
		ctx: {
			log: jest.fn(),
			t: (key: string) => key,
			now: Date.now,
			read: { catalog: async () => null, paymentMethod: () => null },
			register: { resolveSession: async () => ({ registerId: null, sessionId: null }) },
			store: { preventOverselling: false, priceDecimals: 2 },
		},
		actor: { userId: 7, registerId: 'till', sessionId: null },
	}),
}));

jest.mock('@wcpos/components/dialog', () => {
	function Wrapper({ children }: React.PropsWithChildren) {
		return <>{children}</>;
	}
	return {
		Dialog: ({ open, children }: React.PropsWithChildren<{ open: boolean }>) =>
			open ? <>{children}</> : null,
		DialogContent: Wrapper,
		DialogFooter: ({
			destructive,
			secondary,
			intent,
		}: import('@wcpos/components/dialog').DialogFooterProps) => (
			<>
				{Object.entries({ destructive, secondary, intent })
					.flatMap(([slot, actions]) => [actions].flat().map((action) => ({ slot, action })))
					.filter(
						(
							entry
						): entry is { slot: string; action: import('@wcpos/components/dialog').FooterButton } =>
							!!entry.action
					)
					.map(({ slot, action }) => (
						<button
							key={action.testID}
							data-slot={slot}
							data-testid={action.testID}
							disabled={action.disabled || action.loading}
							onClick={action.onPress as unknown as React.MouseEventHandler}
						>
							{action.label}
						</button>
					))}
			</>
		),
		DialogHeader: Wrapper,
		DialogTitle: Wrapper,
	};
});
jest.mock('@wcpos/components/button', () => ({
	Button: ({
		children,
		onPress,
		testID,
		disabled,
	}: React.PropsWithChildren<{
		onPress: () => void;
		testID: string;
		disabled?: boolean;
	}>) => (
		<button data-testid={testID} onClick={onPress} disabled={disabled}>
			{children}
		</button>
	),
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('./buttons/edit-order-meta', () => ({
	EditOrderMeta: ({ onUnsentChange }: { onUnsentChange?: (unsent: boolean) => void }) => (
		<button data-testid="mock-hand-over" onClick={() => onUnsentChange?.(true)} />
	),
}));
jest.mock('../contexts/overlay-side', () => ({ usePanelSide: () => 'left' }));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ setParams: jest.fn() }) }));
jest.mock('@wcpos/query', () => ({
	useQueryRuntime: () => ({ engine: { write: mockDelete } }),
	useRecordField: (record: unknown, select: (value: unknown) => unknown) => select(record),
}));
jest.mock('../../../../services/register/use-register-binding', () => ({
	useBoundRegisterReader: () => () => null,
}));
jest.mock('../../hooks/mutations/use-local-mutation', () => ({}));
jest.mock('../../hooks/use-storage-health', () => ({
	useStorageMoneyPathGuard: () => ({ storageDegraded: false, blockIfDegraded: mockGuard }),
}));
jest.mock('../../contexts/use-push-document', () => ({ usePushDocument: () => mockPush }));
jest.mock('../contexts/current-order', () => ({
	useCurrentOrder: () => ({ currentOrderRecord: mockOrder }),
	useCurrentOrderRecord: () => mockOrder,
	useCurrentOrderActions: () => ({
		getCurrentOrderRecord: () => mockOrder,
		setCurrentOrderID: jest.fn(),
	}),
}));

beforeEach(() => {
	jest.clearAllMocks();
	mockSequence.length = 0;
});
function renderSheet() {
	const onOpenChange = jest.fn(() => mockSequence.push('close'));
	render(
		<OrderSheet
			open
			onOpenChange={onOpenChange}
			order={mockOrder as unknown as React.ComponentProps<typeof OrderSheet>['order']}
		/>
	);
	return onOpenChange;
}
it('closes through onBeforeVoid before the real void hook starts its flow', async () => {
	const onOpenChange = renderSheet();
	fireEvent.click(screen.getByTestId('void-button'));
	expect(onOpenChange).toHaveBeenCalledWith(false);
	await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
	expect(mockSequence).toEqual(['close', 'guard', 'void']);
});
it('renders Save to store on the existing save-to-server-button', async () => {
	renderSheet();
	expect(screen.getByTestId('order-print-button')).toBeTruthy();
	const save = screen.getByTestId('save-to-server-button');
	expect(save.textContent).toBe('Save to store');
	fireEvent.click(save);
	await waitFor(() => expect(mockPush).toHaveBeenCalledWith(mockOrder));
});

// Use the real foot and sheet; only the native primitives and data dependencies are doubled.
jest.mock('../../../../services/register-session/use-register-status', () => ({
	useRegisterStatus: () => ({ sessionsOn: false, session: null, overdue: false }),
}));
jest.mock('./note-row', () => ({ NoteRow: () => null }));
jest.mock('./buttons/pay', () => ({ PayButton: () => <button data-testid="checkout-button" /> }));
jest.mock('@wcpos/components/hstack', () => ({
	HStack: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/icon-button', () => ({
	IconButton: ({ testID, onPress }: { testID: string; onPress: () => void }) => (
		<button data-testid={testID} onClick={onPress} />
	),
}));
// The foot's ⋮ tooltip reaches the safe-area native module; pass it through.
jest.mock('@wcpos/components/tooltip', () => ({
	Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
// The cart root's wiring, as `pos/cart/index.tsx` does it: the foot asks, the root pins the
// sheet to the order it opened for.
function FootWithSheet() {
	const [editing, setEditing] = React.useState<typeof mockOrder | null>(null);
	return (
		<>
			<CartFoot
				onOpenRegister={jest.fn()}
				onCloseRegister={jest.fn()}
				onOpenSheet={() => setEditing(mockOrder)}
			/>
			<OrderSheet
				open={editing !== null}
				onOpenChange={(open) => {
					if (!open) setEditing(null);
				}}
				order={
					(editing ?? mockOrder) as unknown as React.ComponentProps<typeof OrderSheet>['order']
				}
			/>
		</>
	);
}
it('keeps Void out of the cart column until the order sheet opens', () => {
	render(<FootWithSheet />);
	expect(screen.getByTestId('checkout-button')).toBeTruthy();
	expect(screen.queryByTestId('void-button')).toBeNull();
	fireEvent.click(screen.getByTestId('order-meta-button'));
	expect(screen.getByTestId('void-button')).toBeTruthy();
});

it('does not run the footer action hooks while the sheet is closed', () => {
	const sync = jest.spyOn(syncOrder, 'useSyncOrder');
	const voidHook = jest.spyOn(voidOrder, 'useVoidOrder');
	try {
		const props = {
			onOpenChange: jest.fn(),
			order: mockOrder as unknown as React.ComponentProps<typeof OrderSheet>['order'],
		};
		const view = render(<OrderSheet {...props} open={false} />);
		expect(sync).not.toHaveBeenCalled();
		expect(voidHook).not.toHaveBeenCalled();
		view.rerender(<OrderSheet {...props} open />);
		expect(sync).toHaveBeenCalledTimes(1);
		expect(voidHook).toHaveBeenCalledTimes(1);
		view.rerender(<OrderSheet {...props} open={false} />);
		expect(sync).toHaveBeenCalledTimes(1);
		expect(voidHook).toHaveBeenCalledTimes(1);
	} finally {
		sync.mockRestore();
		voidHook.mockRestore();
	}
});

// The record dialog's shell has its own suite; this one drives the form and the footer it carries.
let mockRecordDialogProps: Record<string, unknown> = {};
jest.mock('../../components/record-dialog', () => ({
	RecordDialog: (props: {
		record: unknown;
		form: (record: unknown) => React.ReactNode;
		footer?: React.ReactNode;
	}) => {
		mockRecordDialogProps = props;
		return (
			<>
				{props.form(props.record)}
				{props.footer}
			</>
		);
	},
}));

it('a pending hand-over takes the primary: Save to store drops behind Print', () => {
	renderSheet();
	const slots = () =>
		Array.from(document.querySelectorAll('[data-slot]'), (button) => [
			button.getAttribute('data-testid'),
			button.getAttribute('data-slot'),
		]);
	expect(slots()).toEqual([
		['void-button', 'destructive'],
		['order-print-button', 'secondary'],
		['save-to-server-button', 'intent'],
	]);
	fireEvent.click(screen.getByTestId('mock-hand-over'));
	expect(slots()).toEqual([
		['void-button', 'destructive'],
		['order-print-button', 'secondary'],
		['save-to-server-button', 'secondary'],
	]);
	expect(document.querySelector('[data-slot="intent"]')).toBeNull();
});

it("the cart's Order details keeps its JSON tab", () => {
	renderSheet();
	expect(mockRecordDialogProps.payload).toEqual({ id: 1 });
	expect(mockRecordDialogProps).not.toHaveProperty('json');
});
