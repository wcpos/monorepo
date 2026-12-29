import * as React from 'react';
import { Text } from 'react-native';

import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { ErrorBoundary } from '@wcpos/components/error-boundary';

import AppLayout from '../app/(app)/_layout';

/**
 * A route chunk that cannot be fetched offline throws in render ("Loading module … failed").
 * The error screen that replaces the screens must not take the money-command recovery with
 * it: a payment taken offline is re-sent on reconnect while that screen is up (dev-pro orders
 * 393336 and 393429, 2026-12-29). The real `SaleCompletionBridge` is mounted by the real
 * layout; only the recovery's edge (`moneyCommandRecovery`) is a probe.
 */

type Listener = () => void;
function mockExternal<T>(initial: T) {
	let value = initial;
	const listeners = new Set<Listener>();
	return {
		get: () => value,
		set: (next: T) => {
			value = next;
			listeners.forEach((listener) => listener());
		},
		subscribe: (listener: Listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

const mockOnline = mockExternal('offline');
const mockScreenThrows = mockExternal(false);
/** A store database as far as the layout's own bridges touch it (host metrics state). */
const storeDB = (name: string) => ({
	name,
	addState: async () => ({ get: () => [], set: async () => undefined }),
});
const mockSite = { wp_api_url: 'https://example.com/wp-json/', use_instance_header: false };
const mockSession = mockExternal({
	site: mockSite,
	wpCredentials: { id: 7, uuid: 'cashier-1' },
	store: { id: 1 },
	storeDB: storeDB('store-1'),
	userDB: {},
});

type Recovery = { recover: jest.Mock; suspend: jest.Mock; resume: jest.Mock };
const mockRecoveries: Recovery[] = [];

jest.mock('@wcpos/query', () => {
	const ReactActual = jest.requireActual<typeof import('react')>('react');
	const runtime = {};
	return {
		QueryProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
		useFollowedCollection: () => ({}),
		useDocField: (source: Record<string, unknown>, select: (value: unknown) => unknown) =>
			select(source),
		useQueryRuntime: () => ReactActual.useMemo(() => runtime, []),
		RECOVERY_RETRY_DELAYS_MS: [1000],
		residentHoldsAnswer: jest.fn(),
		observeResidentOrders: () => jest.requireActual('rxjs').NEVER,
		moneyCommandRecovery: () => {
			const recovery = {
				recover: jest.fn(async () => []),
				suspend: jest.fn(),
				resume: jest.fn(),
			};
			mockRecoveries.push(recovery);
			return recovery;
		},
	};
});
jest.mock('@wcpos/query/store-local', () => ({
	awaitAdoption: jest.fn(),
	countCompletionStart: jest.fn(),
	observePendingCompletions: () => jest.requireActual('rxjs').NEVER,
	pendingCompletions: async () => ({}),
	readAwaitingAnswer: async () => [],
	resolveCompletionAttempt: jest.fn(),
}));
jest.mock('@wcpos/query/record-readers', () => ({ readResidentOrder: async () => null }));
jest.mock('@wcpos/query/user-db', () => ({
	credentialsTokenOwner: (credentials: unknown) => credentials,
}));
jest.mock('@wcpos/core/contexts/app-state', () => {
	const ReactActual = jest.requireActual<typeof import('react')>('react');
	const useStoreSession = () =>
		ReactActual.useSyncExternalStore(mockSession.subscribe, mockSession.get, mockSession.get);
	return { useAppState: useStoreSession, useStoreSession };
});
jest.mock('@wcpos/hooks/use-online-status', () => {
	const ReactActual = jest.requireActual<typeof import('react')>('react');
	return {
		OnlineStatusProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
		useOnlineStatus: () => ({
			status: ReactActual.useSyncExternalStore(
				mockOnline.subscribe,
				mockOnline.get,
				mockOnline.get
			),
		}),
	};
});
jest.mock('expo-router', () => {
	const ReactActual = jest.requireActual<typeof import('react')>('react');
	function Screen() {
		const throws = ReactActual.useSyncExternalStore(
			mockScreenThrows.subscribe,
			mockScreenThrows.get,
			mockScreenThrows.get
		);
		if (throws) throw new Error('Loading module https://example.com/_expo/rest.js failed.');
		return null;
	}
	function Stack() {
		return <Screen />;
	}
	Stack.Screen = mockNull;
	return { Stack };
});
// The real FallbackScreen; the gate it draws is reduced to its words and actions (its logo and
// icons load ESM the test environment cannot), so the test reads what the cashier is offered.
type MockGateAction = { label: string; testID?: string; onPress?: () => void };
jest.mock('../../../packages/components/src/gate-screen', () => {
	const { Text: RNText } = jest.requireActual<typeof import('react-native')>('react-native');
	function GateScreen(props: {
		testID?: string;
		title: string;
		detail?: string;
		primary?: MockGateAction;
		secondary?: MockGateAction;
	}) {
		const actions = [props.primary, props.secondary].filter(
			(action): action is MockGateAction => !!action
		);
		return (
			<>
				<RNText testID={props.testID}>{props.title}</RNText>
				<RNText testID="gate-detail">{props.detail}</RNText>
				{actions.map((action) => (
					<RNText key={action.label} testID="gate-action" onPress={action.onPress}>
						{action.label}
					</RNText>
				))}
			</>
		);
	}
	return { GateScreen };
});

// The sale-completion bridge's session inputs.
jest.mock('@wcpos/core/screens/main/pos/checkout/hooks/use-sale-context', () => {
	const ctx = { dp: 2, actor: null };
	return { useSaleContext: () => ctx };
});
jest.mock('@wcpos/core/screens/main/hooks/use-rest-http-client', () => {
	const http = { post: jest.fn() };
	return { useRestHttpClient: () => http };
});
jest.mock('@wcpos/core/screens/main/hooks/use-payment-methods', () => {
	const methods = { byId: new Map() };
	return { usePaymentMethods: () => methods };
});
jest.mock('@wcpos/core/screens/main/pos/commands/use-order-ledger-write', () => {
	const write = { writeLedgerChanges: jest.fn() };
	return { useOrderLedgerWrite: () => write };
});
jest.mock('@wcpos/core/services/terminal-payments', () => ({
	getTerminalPaymentsServiceStartVersion: () => 0,
	subscribeTerminalPaymentsServiceStart: () => () => undefined,
}));

// Everything else the layout mounts is not this test's concern.
// Declarations, so the hoisted factories can name them before this line runs.
function mockNull() {
	return null;
}
function mockPass({ children }: { children: React.ReactNode }) {
	return <>{children}</>;
}
jest.mock('@wcpos/components/portal', () => ({ PortalHost: mockNull }));
// The real boundary; its default banner draws icons through uniwind (ESM, untransformed here).
jest.mock('../../../packages/components/src/error-boundary/fallback', () => ({
	Fallback: mockNull,
}));
jest.mock('@wcpos/core/contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('@wcpos/core/contexts/app-state/engine-scope-port', () => ({
	registerEngineScopeSwitcher: jest.fn(),
}));
jest.mock('@wcpos/core/hooks/use-locale', () => ({ useLocale: () => ({ locale: 'en' }) }));
jest.mock('@wcpos/core/hooks/use-site-info', () => ({ useSiteInfo: jest.fn() }));
jest.mock('@wcpos/core/hooks/use-site-transport', () => ({ useSiteTransport: () => ({}) }));
jest.mock('@wcpos/core/hooks/use-update-required', () => ({ useUpdateRequired: () => null }));
jest.mock('@wcpos/core/hooks/use-user-validation', () => ({ useUserValidation: jest.fn() }));
jest.mock('@wcpos/core/screens/main/components/online-status/online-status-logger', () => ({
	OnlineStatusLogger: mockNull,
}));
jest.mock('@wcpos/core/screens/main/components/search-meta-keys-bridge', () => ({
	SearchMetaKeysBridge: mockNull,
}));
jest.mock('@wcpos/core/screens/main/components/search-warmup-bridge', () => ({
	SearchWarmupBridge: mockNull,
}));
/** The background download of the screens outside the POS: mounts and unmounts counted. */
const mockWarmup = { mounts: 0, unmounts: 0 };
jest.mock('@wcpos/core/screens/main/rest/warmup-bridge', () => {
	const ReactActual = jest.requireActual<typeof import('react')>('react');
	function RestWarmupBridge() {
		ReactActual.useEffect(() => {
			mockWarmup.mounts += 1;
			return () => {
				mockWarmup.unmounts += 1;
			};
		}, []);
		return null;
	}
	return { RestWarmupBridge };
});
jest.mock('@wcpos/core/screens/main/components/money-owner-hint-bridge', () => ({
	MoneyOwnerHintBridge: mockNull,
}));
jest.mock('@wcpos/core/screens/main/components/unsent-changes-bridge', () => ({
	UnsentChangesBridge: mockNull,
}));
jest.mock('@wcpos/core/screens/main/components/variation-parent-bridge', () => ({
	VariationParentBridge: mockNull,
}));
jest.mock('@wcpos/core/services/register-session/bridge', () => ({
	RegisterSessionBridge: mockNull,
}));
jest.mock('@wcpos/core/services/permissions-refresh/bridge', () => ({
	PermissionsRefreshBridge: mockNull,
}));
jest.mock('@wcpos/core/services/permissions-refresh/capability-reset-bridge', () => ({
	CapabilityResetBridge: mockNull,
}));
jest.mock('@wcpos/core/services/till-lock/till-lock-bridge', () => ({ TillLockBridge: mockNull }));
jest.mock('@wcpos/core/screens/main/receipt/email-queue/bridge', () => ({
	ReceiptEmailQueueBridge: mockNull,
}));
jest.mock('@wcpos/core/screens/main/contexts/extra-data', () => ({ ExtraDataProvider: mockPass }));
jest.mock('@wcpos/core/screens/main/contexts/ui-settings', () => ({
	UISettingsProvider: mockPass,
}));
jest.mock('@wcpos/core/screens/main/contexts/withheld-fields-provider', () => ({
	WithheldFieldsProvider: mockPass,
}));
jest.mock('@wcpos/core/screens/main/pos/cart/new-customer-link-bridge', () => ({
	NewCustomerLinkBridge: mockNull,
}));
jest.mock('@wcpos/core/screens/main/orders/tax-location-locked-bridge', () => ({
	TaxLocationLockedBridge: mockNull,
}));
jest.mock('@wcpos/core/screens/main/orders/permission-refused-bridge', () => ({
	PermissionRefusedBridge: mockNull,
}));
jest.mock('@wcpos/core/screens/main/pos/checkout/payments/server/terminal-payments-bridge', () => ({
	TerminalPaymentsBridge: mockNull,
}));
jest.mock('@wcpos/core/screens/main/hooks/barcodes/scan-hub-context', () => ({
	ScanHubProvider: mockPass,
}));
jest.mock('@wcpos/core/screens/main/hooks/use-coupon-types', () => ({
	useStoreCalculatedCouponTypes: () => null,
}));
jest.mock('@wcpos/core/screens/main/update-required', () => ({ UpdateRequired: mockNull }));
jest.mock('@wcpos/core/screens/main/compat-gate', () => ({ CompatGate: mockPass }));
jest.mock('@wcpos/core/screens/main/pos/customer-display/use-customer-display-service', () => ({
	useCustomerDisplayService: () => undefined,
}));
jest.mock('@wcpos/printer', () => ({ RasterizeProvider: mockPass }));
jest.mock('@wcpos/utils/user-activity', () => ({ markUserActivity: jest.fn() }));
jest.mock('@wcpos/utils/logger', () => ({
	getLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
	isErrorReported: () => false,
	setDatabase: jest.fn(),
}));
jest.mock('../lib/payment-drivers', () => ({ StripeTerminalDriverRegistration: mockNull }));
jest.mock('../components/sync-config-bridge', () => ({ SyncConfigBridge: mockNull }));
jest.mock('../components/use-navigation-background', () => ({
	useNavigationBackground: () => '#fff',
}));
jest.mock('../lib/connectivity', () => ({ setAppOnlineStatus: jest.fn() }));
jest.mock('../lib/create-app-engine', () => ({
	createAppSyncEngine: jest.fn(),
	createSessionFetcherOptions: jest.fn(() => ({})),
	switchAppEngineScope: jest.fn(),
}));
jest.mock('../lib/legacy-scope-inventory', () => ({ runLegacyInventory: jest.fn() }));
jest.mock('../lib/metrics', () => ({
	getMetricsBuckets: jest.fn(),
	hydrateMetricsBuckets: jest.fn(),
	resetMetricsBuckets: jest.fn(),
}));
jest.mock('../lib/sync-status-persistence-bridge', () => ({
	SyncStatusPersistenceBridge: mockNull,
}));

/** The boundary in `HydrationProviders` the layout renders under, which caught this on main. */
function HydrationBoundaryStandIn() {
	return <Text testID="hydration-boundary">error screen above the session</Text>;
}
const tree = (signedIn = true) => (
	<ErrorBoundary FallbackComponent={HydrationBoundaryStandIn}>
		{signedIn ? <AppLayout /> : null}
	</ErrorBoundary>
);
const settle = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
/** The host views drawn with this test id. */
const shown = (testID: string) =>
	view.root.findAll((node) => typeof node.type === 'string' && node.props.testID === testID);
const recovers = () => mockRecoveries.map((recovery) => recovery.recover.mock.calls.length);

let view: ReactTestRenderer;
beforeEach(async () => {
	mockRecoveries.length = 0;
	mockWarmup.mounts = 0;
	mockWarmup.unmounts = 0;
	mockOnline.set('offline');
	mockScreenThrows.set(false);
	mockSession.set({ ...mockSession.get(), store: { id: 1 }, storeDB: storeDB('store-1') });
	jest.spyOn(console, 'error').mockImplementation(() => undefined);
	await act(async () => {
		view = create(tree());
	});
	await settle();
	// A cash payment is taken offline, then a screen's chunk cannot be fetched.
	await act(async () => mockScreenThrows.set(true));
	await settle();
});
afterEach(() => {
	act(() => view.unmount());
	jest.restoreAllMocks();
});

describe('money-command recovery behind the error screen', () => {
	it('re-sends the offline payment on reconnect while the error screen is up', async () => {
		await act(async () => mockOnline.set('online-website-available'));
		await settle();

		// One session, one re-send: never suspended, never started twice.
		expect(recovers()).toEqual([1]);
		expect(mockRecoveries[0].suspend).not.toHaveBeenCalled();
		// The screen-level boundary caught it, below the session's bridges.
		expect(shown('hydration-boundary')).toHaveLength(0);
		expect(shown('error-boundary-screen')).toHaveLength(1);
		// The background download of the other screens is not cancelled by it either.
		expect(mockWarmup).toEqual({ mounts: 1, unmounts: 0 });
	});

	it('offers the cashier only Try again, as main does: no reset for a network failure', () => {
		expect(shown('gate-action').map((node) => node.props.children)).toEqual(['Try again']);
		expect(shown('gate-detail')[0].props.children).toBe(
			'Loading module https://example.com/_expo/rest.js failed.'
		);
	});

	it('Try again remounts only the screens: the same recovery and warm-up stay mounted', async () => {
		const recovery = mockRecoveries[0];
		await act(async () => mockScreenThrows.set(false));
		await act(async () => shown('gate-action')[0].props.onPress());
		await settle();

		expect(shown('error-boundary-screen')).toHaveLength(0);
		expect(mockRecoveries).toEqual([recovery]);
		expect(recovery.suspend).not.toHaveBeenCalled();
		expect(mockWarmup).toEqual({ mounts: 1, unmounts: 0 });
	});

	it('stops at logout exactly as before', async () => {
		await act(async () => view.update(tree(false)));
		expect(mockRecoveries[0].suspend).toHaveBeenCalledTimes(1);

		await act(async () => mockOnline.set('online-website-available'));
		await settle();
		expect(recovers()).toEqual([0]);
	});

	it('hands over at a store switch: only the new store re-sends, once', async () => {
		await act(async () =>
			mockSession.set({ ...mockSession.get(), store: { id: 2 }, storeDB: storeDB('store-2') })
		);
		await settle();
		expect(mockRecoveries).toHaveLength(2);
		expect(mockRecoveries[0].suspend).toHaveBeenCalled();
		expect(mockRecoveries[1].suspend).not.toHaveBeenCalled();

		await act(async () => mockOnline.set('online-website-available'));
		await settle();
		expect(recovers()).toEqual([0, 1]);
	});
});
