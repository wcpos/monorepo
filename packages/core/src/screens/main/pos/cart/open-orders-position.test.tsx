/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { OpenOrders } from './index';
import {
	hasSurface,
	invokeSurface,
	SurfaceNotMountedError,
} from '../../../../extensions/commands/surfaces';

let mockPosition = 'bottom';
let mockIsNew = false;
let mockStage = 'cart';
let mockBindingStatus = 'bound';
let mockDirectoryFailed = false;
let mockRetrying: false | 'none' | 'failed' = false;

// Every permission held: this suite tests the controls, not their gates (roadmap#627).
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: new Proxy({}, { get: () => true }) }),
}));
jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('@wcpos/components/receipt-edge', () => ({ ReceiptEdge: () => null }));
jest.mock('./register-bar', () => ({ RegisterBar: () => null }));
// The strip's portal comes with the edge surface, which reads the safe-area insets.
jest.mock('react-native-safe-area-context', () => ({
	useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('../../components/session-hold-banner', () => ({ SessionHoldBanner: () => null }));
jest.mock('../../components/scanner-reset-notice', () => ({ ScannerResetNotice: () => null }));
jest.mock('./register-gate-card', () => ({
	RegisterGateCard: ({ failed }: { failed: boolean }) => (
		<div data-testid="register-gate-card" data-failed={String(failed)} />
	),
}));
jest.mock('./register-picker', () => ({ RegisterPicker: () => null }));
jest.mock('./open-register-card', () => ({
	OpenRegisterCard: () => <div data-testid="open-register-card" />,
	CountingElsewhereCard: () => <div data-testid="counting-elsewhere-card" />,
}));
jest.mock('./register-count', () => ({ RegisterCount: () => null }));
jest.mock('../../../../services/register/use-register-binding', () => ({
	useRegisterBinding: () => ({
		status: mockBindingStatus,
		failed: mockDirectoryFailed,
		retrying: mockRetrying,
		registers: [],
	}),
}));
let mockSession: { session: unknown; sessionsOn: boolean; loaded?: boolean } = {
	session: null,
	sessionsOn: false,
};
jest.mock('../../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => {
		const value = { loaded: true, ...mockSession, overdue: false };
		const { deriveRegisterAllowed, deriveRegisterState } = jest.requireActual(
			'../../../../services/register-session/register-state'
		);
		return {
			...value,
			state: deriveRegisterState({
				binding: { status: mockBindingStatus, failed: mockDirectoryFailed, retrying: mockRetrying },
				sessionsOn: value.sessionsOn,
				loaded: value.loaded,
				session: value.session,
				countingHere: false,
				refusedClose: false,
			}),
			allowed: deriveRegisterAllowed({
				binding: { status: mockBindingStatus },
				session: value.session,
				countingHere: false,
				refusedClose: false,
				canManageCash: false,
				figuresPending: false,
				sessionUnreachable: false,
			}),
		};
	},
}));
jest.mock('../../contexts/ui-settings', () => ({
	useUISettings: () => ({ uiSettings: { openOrdersPosition: mockPosition } }),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: <T,>(source: T, select: (value: T) => unknown) => select(source),
}));
jest.mock('../contexts/current-order', () => ({
	useCurrentOrder: () => ({ currentOrderRecord: { uuid: 'order-1', isNew: mockIsNew } }),
}));
jest.mock('./table', () => ({ CartTable: () => <div data-testid="cart-table" /> }));
jest.mock('./totals', () => ({ Totals: () => <div /> }));
jest.mock('./totals-changed-banner', () => ({ CartTotalsChangedBanner: () => <div /> }));
jest.mock('./conditions-notice', () => ({ CartConditionsNotice: () => null }));
jest.mock('../conditions/use-cart-conditions', () => ({
	CartConditionsProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('./cart-header', () => ({ CartHeader: () => <div data-testid="cart-header" /> }));
jest.mock('@wcpos/components/empty-state', () => ({
	EmptyState: ({ testID }: { testID?: string }) => <div data-testid={testID} />,
}));
jest.mock('./foot', () => ({
	CartFoot: ({ onOpenSheet }: { onOpenSheet: () => void }) => (
		<div data-testid="checkout-button" onClick={onOpenSheet} />
	),
}));
jest.mock('./order-sheet', () => ({
	OrderSheet: ({ open }: { open: boolean }) => (open ? <div data-testid="order-sheet" /> : null),
}));
const mockVoidOrder = jest.fn();
jest.mock('../hooks/use-void-order', () => ({
	useVoidOrder: ({ onBeforeVoid }: { onBeforeVoid?: () => void }) => ({
		voidOrder: async () => {
			onBeforeVoid?.();
			mockVoidOrder();
		},
		storageDegraded: false,
	}),
}));
let mockScreenFocused = true;
jest.mock('expo-router/react-navigation', () => ({ useIsFocused: () => mockScreenFocused }));
jest.mock('./tabs', () => ({
	OpenOrderTabs: ({ onCoverChange }: { onCoverChange: (covered: boolean) => Promise<void> }) => (
		<button data-testid="open-orders" onClick={() => void onCoverChange(true)} />
	),
}));

// Keep the slot and its registration real; replace native chrome and data-heavy children.
jest.mock('@wcpos/components/error-boundary', () => ({
	ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('@wcpos/components/card', () => ({
	Card: ({ children }: { children: React.ReactNode }) => (
		<div data-testid="cart-card">{children}</div>
	),
	CardContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/hstack', () => ({
	HStack: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/button', () => ({
	Button: ({ children }: { children?: React.ReactNode }) => <button>{children}</button>,
}));
jest.mock('@wcpos/components/text', () => ({
	Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

describe('open orders position', () => {
	it.each(['draft', 'cart', 'checkout'])(
		'places the cart bar before/after the card (%s)',
		(stage) => {
			mockIsNew = stage === 'draft';
			mockStage = stage;
			mockPosition = 'top';
			const { rerender } = render(<OpenOrders isColumn />);
			// The frame is now a View, not Card. Keep comparing the whole cart surface.
			const cartSurface = () =>
				stage === 'checkout'
					? screen.getByTestId('cart-card')
					: screen.getByTestId('cart-header').parentElement!;
			if (stage === 'checkout') {
				expect(screen.queryByTestId('cart-table')).toBeNull();
				expect(screen.queryByTestId('checkout-button')).toBeNull();
			}
			expect(screen.getByTestId('open-orders').compareDocumentPosition(cartSurface())).toBe(
				Node.DOCUMENT_POSITION_FOLLOWING
			);

			mockPosition = 'bottom';
			rerender(<OpenOrders isColumn />);
			expect(screen.getByTestId('open-orders').compareDocumentPosition(cartSurface())).toBe(
				Node.DOCUMENT_POSITION_PRECEDING
			);
		}
	);
});

jest.mock('../checkout/checkout-mode', () => ({
	useOrderCheckoutStage: (record: { isNew?: boolean }) => (record.isNew ? 'cart' : mockStage),
}));
jest.mock('./stilled-cart', () => ({ StilledCart: () => <div data-testid="cart-card" /> }));

it('hides the open-order tabs while the register is closed or counting', () => {
	mockIsNew = false;
	mockStage = 'cart';
	mockPosition = 'top';
	mockSession = { session: null, sessionsOn: true };
	try {
		const { rerender } = render(<OpenOrders isColumn />);
		expect(screen.queryByTestId('open-orders')).toBeNull();
		mockSession = { session: { id: 's', status: 'counting' }, sessionsOn: true };
		rerender(<OpenOrders isColumn />);
		expect(screen.queryByTestId('open-orders')).toBeNull();
		mockSession = { session: { id: 's', status: 'open' }, sessionsOn: true };
		rerender(<OpenOrders isColumn />);
		expect(screen.getByTestId('open-orders')).toBeTruthy();
	} finally {
		mockSession = { session: null, sessionsOn: false };
	}
});

it('shows neither the Open register card nor the cart until the session has loaded', () => {
	mockIsNew = false;
	mockStage = 'cart';
	mockPosition = 'top';
	mockSession = { session: null, sessionsOn: true, loaded: false };
	try {
		const { rerender } = render(<OpenOrders isColumn />);
		expect(screen.getByTestId('cart-column-loading')).toBeTruthy();
		expect(screen.queryByTestId('open-register-card')).toBeNull();
		expect(screen.queryByTestId('cart-header')).toBeNull();
		expect(screen.queryByTestId('open-orders')).toBeNull();
		mockSession = { session: { id: 's', status: 'open' }, sessionsOn: true, loaded: true };
		rerender(<OpenOrders isColumn />);
		expect(screen.queryByTestId('cart-column-loading')).toBeNull();
		expect(screen.queryByTestId('open-register-card')).toBeNull();
		expect(screen.getByTestId('cart-header')).toBeTruthy();
		mockSession = { session: null, sessionsOn: true, loaded: true };
		rerender(<OpenOrders isColumn />);
		expect(screen.getByTestId('open-register-card')).toBeTruthy();
	} finally {
		mockSession = { session: null, sessionsOn: false };
	}
});

it('takes the covered cart out of the tab order and the accessibility tree while the list is open', () => {
	mockIsNew = false;
	mockStage = 'cart';
	render(<OpenOrders isColumn />);
	const body = screen.getByTestId('cart-column-body');
	expect(body.getAttribute('aria-hidden')).not.toBe('true');
	expect(body.hasAttribute('inert')).toBe(false);
	fireEvent.click(screen.getByTestId('open-orders'));
	expect(body.getAttribute('aria-hidden')).toBe('true');
	expect(body.hasAttribute('inert')).toBe(true);
	// The strip itself stays reachable: it is how the list is closed.
	expect(body.contains(screen.getByTestId('open-orders'))).toBe(false);
});

it('registers the void path as the void surface while the column is mounted, sheet closed or open (roadmap#428)', async () => {
	mockIsNew = false;
	mockStage = 'cart';
	mockVoidOrder.mockClear();
	const { unmount } = render(<OpenOrders isColumn />);
	await act(() => invokeSurface('void'));
	expect(mockVoidOrder).toHaveBeenCalledTimes(1);
	// With the sheet open, the surface closes it before the void, as the sheet's button does.
	fireEvent.click(screen.getByTestId('checkout-button'));
	expect(screen.getByTestId('order-sheet')).toBeTruthy();
	await act(() => invokeSurface('void'));
	expect(screen.queryByTestId('order-sheet')).toBeNull();
	expect(mockVoidOrder).toHaveBeenCalledTimes(2);
	unmount();
	await expect(invokeSurface('void')).rejects.toBeInstanceOf(SurfaceNotMountedError);
});

it('registers the cart surface only while the column shows the cart (roadmap#428)', () => {
	mockIsNew = false;
	mockStage = 'cart';
	mockSession = { session: null, sessionsOn: true };
	try {
		// The Open register card: the column is mounted, the cart is not shown.
		const { rerender, unmount } = render(<OpenOrders isColumn />);
		expect(hasSurface('cart')).toBe(false);
		expect(hasSurface('void')).toBe(true);
		mockSession = { session: { id: 's', status: 'counting' }, sessionsOn: true };
		rerender(<OpenOrders isColumn />);
		expect(hasSurface('cart')).toBe(false);
		mockSession = { session: { id: 's', status: 'open' }, sessionsOn: true };
		rerender(<OpenOrders isColumn />);
		expect(hasSurface('cart')).toBe(true);
		// Covered by the open-orders list: inert, so no cart command may reach it (Codex on #2521).
		fireEvent.click(screen.getByTestId('open-orders'));
		expect(hasSurface('cart')).toBe(false);
		// The phone tabs keep the cart mounted behind Products: an unfocused screen drops it too.
		mockSession = { session: { id: 's', status: 'open' }, sessionsOn: true };
		unmount();
		mockScreenFocused = false;
		const second = render(<OpenOrders isColumn />);
		expect(hasSurface('cart')).toBe(false);
		mockScreenFocused = true;
		second.rerender(<OpenOrders isColumn />);
		expect(hasSurface('cart')).toBe(true);
		second.unmount();
		expect(hasSurface('cart')).toBe(false);
	} finally {
		mockSession = { session: null, sessionsOn: false };
	}
});

it.each([
	['none', false, false, false],
	['unknown', true, false, true],
	// Try again in flight: the directory reads `unknown` again, the gate keeps its state.
	['unknown', false, 'none', false],
	['unknown', false, 'failed', true],
] as const)(
	'keeps open-order tabs but hides cart content and commands at the %s gate (failed %s, retrying %s)',
	(status, failed, retrying, cardFailed) => {
		mockBindingStatus = status;
		mockDirectoryFailed = failed;
		mockRetrying = retrying;
		mockStage = 'cart';
		mockIsNew = false;
		try {
			render(<OpenOrders isColumn />);
			expect(screen.getByTestId('open-orders')).toBeTruthy();
			expect(screen.getByTestId('register-gate-card').getAttribute('data-failed')).toBe(
				String(cardFailed)
			);
			expect(screen.queryByTestId('cart-header')).toBeNull();
			expect(screen.queryByTestId('cart-table')).toBeNull();
			expect(screen.queryByTestId('checkout-button')).toBeNull();
			expect(hasSurface('cart')).toBe(false);
		} finally {
			mockBindingStatus = 'bound';
			mockDirectoryFailed = false;
			mockRetrying = false;
		}
	}
);
