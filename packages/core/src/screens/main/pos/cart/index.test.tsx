/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { OpenOrders } from './index';
import { consumeRegisterPanelRequest } from './register-panel-request';
import { hasSurface } from '../../../../extensions/commands/surfaces';

const allCaps = (value: boolean) => ({ canVoidSales: value, canManageCash: value });
let mockCaps: Record<string, boolean> = allCaps(true);
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: mockCaps }),
}));

let mockTear = false;
jest.mock('@wcpos/components/lib/theme-traits', () => ({
	useThemeTraits: () => ({ tear: mockTear }),
}));
jest.mock('@wcpos/components/receipt-edge', () => ({
	ReceiptEdge: () => <svg data-testid="receipt-edge" />,
}));

let mockPosition = 'bottom';
let mockIsNew = false;
let mockStage = 'cart';
let mockBindingStatus = 'bound';
let mockDirectoryFailed = false;
let mockRetrying: false | 'none' | 'failed' = false;

jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('./register-bar', () => ({
	RegisterBar: ({
		panelOpen,
		onPanelOpenChange,
	}: {
		panelOpen: boolean;
		onPanelOpenChange: (open: boolean) => void;
	}) =>
		panelOpen ? <button data-testid="panel-open" onClick={() => onPanelOpenChange(false)} /> : null,
}));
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
let mockSession: {
	session: { id: string; status: string } | null;
	sessionsOn: boolean;
	loaded?: boolean;
	countingHere?: boolean;
	countingElsewhere?: boolean;
	refusedClose?: boolean;
	overdue?: boolean;
	canManageCash?: boolean;
} = {
	session: null,
	sessionsOn: false,
};
jest.mock('../../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => {
		const value = { loaded: true, canManageCash: true, ...mockSession };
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
				countingHere: !!value.countingHere,
				refusedClose: !!value.refusedClose,
			}),
			allowed: deriveRegisterAllowed({
				session: value.session,
				countingHere: !!value.countingHere,
				refusedClose: !!value.refusedClose,
				canManageCash: value.canManageCash,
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
	VStack: ({ children, className }: { children: React.ReactNode; className?: string }) => (
		<div data-classes={className}>{children}</div>
	),
}));
jest.mock('@wcpos/components/button', () => ({
	Button: ({
		children,
		testID,
		onPress,
	}: {
		children?: React.ReactNode;
		testID?: string;
		onPress?: () => void;
	}) => (
		<button data-testid={testID} onClick={onPress}>
			{children}
		</button>
	),
}));
jest.mock('@wcpos/components/text', () => ({
	Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));

jest.mock('../checkout/checkout-mode', () => ({ useOrderCheckoutStage: () => mockStage }));
jest.mock('./stilled-cart', () => ({ StilledCart: () => <div data-testid="cart-card" /> }));
it("the empty cart's Close register requests the count pane without opening its panel", async () => {
	const previous = mockSession,
		previousNew = mockIsNew;
	mockSession = { session: { id: 's', status: 'open' }, sessionsOn: true, overdue: true };
	mockIsNew = true;
	try {
		render(<OpenOrders isColumn />);
		fireEvent.click(screen.getByTestId('checkout-close-register'));
		expect(screen.queryByTestId('panel-open')).toBeNull();
		expect(consumeRegisterPanelRequest()).toBe('count');
	} finally {
		mockSession = previous;
		mockIsNew = previousNew;
		consumeRegisterPanelRequest();
	}
});
it('an overdue empty cart offers no close without the cash permission', () => {
	const previous = mockSession,
		previousNew = mockIsNew;
	mockSession = {
		session: { id: 's', status: 'open' },
		sessionsOn: true,
		overdue: true,
		canManageCash: false,
	};
	mockIsNew = true;
	try {
		render(<OpenOrders isColumn />);
		expect(screen.getByTestId('cart-empty')).toBeTruthy();
		expect(screen.queryByTestId('checkout-close-register')).toBeNull();
	} finally {
		mockSession = previous;
		mockIsNew = previousNew;
	}
});
it.each(['counting', 'closed'])(
	'a restored %s session keeps the cart and requests the count pane once',
	(status) => {
		const previous = mockSession;
		mockSession = {
			session: { id: 's', status },
			sessionsOn: true,
			countingHere: status === 'counting',
		};
		try {
			const view = render(<OpenOrders isColumn />);
			expect(screen.getByTestId('cart-table')).toBeTruthy();
			expect(screen.getByTestId('checkout-button')).toBeTruthy();
			expect(screen.queryByTestId('counting-elsewhere-card')).toBeNull();
			expect(screen.queryByTestId('panel-open')).toBeNull();
			expect(consumeRegisterPanelRequest()).toBe('count');
			mockSession = { ...mockSession, session: { id: 's', status } };
			view.rerender(<OpenOrders isColumn />);
			expect(screen.queryByTestId('panel-open')).toBeNull();
			expect(consumeRegisterPanelRequest()).toBeNull();
		} finally {
			mockSession = previous;
			consumeRegisterPanelRequest();
		}
	}
);

it.each([true, false])('keeps the cart only for this device’s count (countingHere=%s)', (here) => {
	const previous = mockSession;
	mockSession = {
		session: { id: 's', status: 'counting' },
		sessionsOn: true,
		countingHere: here,
		countingElsewhere: !here,
	};
	try {
		render(<OpenOrders isColumn />);
		expect(!!screen.queryByTestId('cart-table')).toBe(here);
		expect(!!screen.queryByTestId('checkout-button')).toBe(here);
		expect(!!screen.queryByTestId('counting-elsewhere-card')).toBe(!here);
	} finally {
		mockSession = previous;
		consumeRegisterPanelRequest();
	}
});

it.each([true, false])('mounts the receipt edge only when tear is %s', (tear) => {
	mockTear = tear;
	try {
		render(<OpenOrders isColumn />);
		const edge = screen.queryByTestId('receipt-edge');
		expect(!!edge).toBe(tear);
		if (edge) {
			expect(edge.parentElement?.firstElementChild).toBe(edge);
			expect(edge.parentElement?.dataset.classes).toContain('bg-cart');
		}
	} finally {
		mockTear = false;
	}
});

it('#2016: a refused close the store reopened at counting keeps the cart and asks for the count', () => {
	const previous = mockSession;
	mockSession = {
		session: { id: 's', status: 'counting' },
		sessionsOn: true,
		countingHere: false,
		refusedClose: true,
	};
	try {
		render(<OpenOrders isColumn />);
		expect(screen.getByTestId('cart-table')).toBeTruthy();
		expect(screen.queryByTestId('counting-elsewhere-card')).toBeNull();
		expect(consumeRegisterPanelRequest()).toBe('count');
	} finally {
		mockSession = previous;
		consumeRegisterPanelRequest();
	}
});

it('#2016: a refused close back at open sells on and forces no pane', () => {
	const previous = mockSession;
	mockSession = {
		session: { id: 's', status: 'open' },
		sessionsOn: true,
		countingHere: false,
		refusedClose: true,
	};
	try {
		render(<OpenOrders isColumn />);
		expect(screen.getByTestId('cart-table')).toBeTruthy();
		expect(consumeRegisterPanelRequest()).toBeNull();
	} finally {
		mockSession = previous;
		consumeRegisterPanelRequest();
	}
});

it('#2016: a refusal after the till let the close go asks for the count again', () => {
	const previous = mockSession;
	const closed = { session: { id: 's', status: 'closed' }, sessionsOn: true };
	mockSession = closed;
	try {
		const view = render(<OpenOrders isColumn />);
		expect(consumeRegisterPanelRequest()).toBe('count');
		mockSession = { session: null, sessionsOn: true };
		view.rerender(<OpenOrders isColumn />);
		mockSession = { ...closed, refusedClose: true };
		view.rerender(<OpenOrders isColumn />);
		expect(consumeRegisterPanelRequest()).toBe('count');
	} finally {
		mockSession = previous;
		consumeRegisterPanelRequest();
	}
});

it('without void_woocommerce_pos_sales the void surface is not registered', () => {
	mockCaps = { ...allCaps(true), canVoidSales: false };
	try {
		render(<OpenOrders isColumn />);
		expect(hasSurface('void')).toBe(false);
	} finally {
		mockCaps = allCaps(true);
	}
});
it('with void_woocommerce_pos_sales the void surface is registered', () => {
	render(<OpenOrders isColumn />);
	expect(hasSurface('void')).toBe(true);
});
