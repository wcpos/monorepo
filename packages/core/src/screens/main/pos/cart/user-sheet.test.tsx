/** @jest-environment jsdom */
import * as React from 'react';

import {
	act,
	cleanup,
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from '@testing-library/react';
import { BehaviorSubject, of } from 'rxjs';

import { CarryAdoptionError } from '@wcpos/query/register-session';
import type { UserDatabase } from '@wcpos/database';
import {
	readRegister,
	recordLiveSession,
	type RegisterDocument,
} from '@wcpos/query/register-session';
import { Toast } from '@wcpos/components/toast';
import { requestStateManager } from '@wcpos/hooks/use-http-client/request-state-manager';
import { PENDING_USER_DB_READ } from '@wcpos/query/user-db';
import { LEDGER_META_KEY } from '@wcpos/order-math';

import { createTestT } from '../../../../../jest/translate';
import * as switchConfirm from './switch-confirm';
import { DrawerTile, UserSheet, useSalesToday } from './user-sheet';
import {
	getTillLock,
	lockTill,
	resetTillLockForTests,
} from '../../../../services/till-lock/till-lock-store';
// The hand-over door imports the print sheet and the session report; neither renders here, and the
// real sheet drags the receipt encoder (ImageData) into jsdom.
jest.mock('../../receipt/print-sheet', () => ({ PrintSheet: () => null }));
jest.mock('../../../../services/register-session/use-session-report', () => ({
	useSessionReport: () => ({ print: jest.fn(), doc: { documentError: null } }),
}));
jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	observeSiteCredentials: () => of(mockCredentials),
	observeCredentialStores: () => of(PENDING_USER_DB_READ, mockOtherStores),
	recordCashierProfile: (...args: unknown[]) => mockRecordCashierProfile(...args),
	readSessionPointer: (...args: unknown[]) => mockReadSessionPointer(...args),
}));
const mockRecordCashierProfile = jest.fn();
const mockCashierHttp = { get: jest.fn() };
jest.mock('@wcpos/hooks/use-http-client', () => ({
	...jest.requireActual('@wcpos/hooks/use-http-client'),
	useHttpClient: () => mockCashierHttp,
}));

const mockCarry = jest.fn();
const mockHttp = { post: jest.fn(), get: jest.fn() };
const mockStoreDB = {};
jest.mock('@wcpos/query/register-session', () => ({
	...jest.requireActual('@wcpos/query/register-session'),
	carryDrawer: (...args: unknown[]) => mockCarry(...args),
}));
jest.mock('../../hooks/use-rest-http-client', () => ({ useRestHttpClient: () => mockHttp }));
let mockTargetKnown = false;
let mockPaying = false;
let mockOnline = true;
jest.mock('../checkout/payments/payment-in-flight', () => ({
	usePaymentInFlight: () => mockPaying,
}));
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: mockOnline ? 'online-website-available' : 'offline' }),
}));

jest.mock('@wcpos/components/radio-group', () => {
	const ReactMock = jest.requireActual('react') as typeof React;
	const Ctx = ReactMock.createContext({ value: '', select: (_value: string) => {} });
	return {
		RadioGroup: ({
			children,
			value,
			onValueChange,
			testID,
		}: React.PropsWithChildren<{
			value: string;
			onValueChange: (value: string) => void;
			testID: string;
		}>) => (
			<Ctx.Provider value={{ value, select: onValueChange }}>
				<div data-testid={testID}>{children}</div>
			</Ctx.Provider>
		),
		RadioGroupOption: ({
			value,
			label,
			description,
			disabled,
			testID,
		}: {
			value: string;
			label: string;
			description?: string;
			disabled?: boolean;
			testID: string;
		}) => {
			const group = ReactMock.useContext(Ctx);
			return (
				<button
					data-testid={testID}
					aria-checked={group.value === value}
					disabled={disabled}
					onClick={() => group.select(value)}
				>
					{label}
					{description}
				</button>
			);
		},
	};
});

// PropertyRow imports Switch, but this sheet never renders that native control.
jest.mock('@wcpos/components/switch', () => ({ Switch: () => null }));
jest.mock('expo-haptics', () => ({}));
jest.mock('@wcpos/components/icon', () => ({
	Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));

jest.mock('@wcpos/components/alert-dialog', () => {
	function Box({ children }: React.PropsWithChildren) {
		return <div>{children}</div>;
	}
	return {
		AlertDialog: ({ children, open }: React.PropsWithChildren<{ open: boolean }>) =>
			open ? <div>{children}</div> : null,
		AlertDialogContent: ({
			children,
			side,
			testID,
		}: React.PropsWithChildren<{ side: string; testID: string }>) => (
			<div data-testid={testID} data-side={side}>
				{children}
			</div>
		),
		DialogDescription: ({ children, testID }: React.PropsWithChildren<{ testID: string }>) => (
			<div data-testid={testID}>{children}</div>
		),
		AlertDialogHeader: Box,
		AlertDialogTitle: Box,
		AlertDialogDescription: Box,
		AlertDialogFooter: jest.requireActual('../../../../../jest/footer.test-utils')
			.AlertDialogFooter,
		AlertDialogAction: Box,
		AlertDialogCancel: Box,
	};
});
jest.mock('@wcpos/components/portal', () => ({
	Portal: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
jest.mock('@wcpos/components/toast', () => ({ Toast: { show: jest.fn() } }));
const mockLogError = jest.fn();
jest.mock('@wcpos/utils/logger', () => {
	const actual = jest.requireActual('@wcpos/utils/logger');
	return {
		...actual,
		log: { ...actual.log, error: (...args: unknown[]) => mockLogError(...args) },
	};
});

jest.mock('@wcpos/components/image', () => ({ Image: () => null }));

let mockOtherStores = [{ id: 2, localID: 'other-store' }];
const mockLogout = jest.fn();
const mockReplace = jest.fn();
let mockStoreId = 2;
let mockStoreTimezone: string | undefined;
let mockStores = ['store-a'];
let mockSwitching = false;
const mockSwitch = jest.fn(async (): Promise<boolean> => true);
jest.mock('../../hooks/store-list-resource', () => ({ storeListResource: () => 'stores' }));
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
jest.mock('./use-switch-store', () => ({
	useSwitchStore: () => ({
		...jest.requireActual('./use-switch-store').useSwitchStore(),
		...(mockSwitching ? { isSwitching: true } : {}),
	}),
}));
const mockLogin = jest.fn(async (_input: unknown) => {});
const mockCredentials = [
	{ uuid: 'current', display_name: 'Cashier' },
	{
		uuid: 'other',
		display_name: 'Other cashier',
	},
];
jest.mock('observable-hooks', () => ({
	...jest.requireActual('observable-hooks'),
	useObservableSuspense: (resource: unknown) =>
		resource === 'stores'
			? mockStores.map((localID, index) => ({ localID, name: localID, id: index + 2 }))
			: mockCredentials,
}));

const mockPush = jest.fn();
let mockSegments = ['(app)', '(drawer)', '(pos)'];
let mockCartSide = 'left';
let mockLastAccess = '2026-10-28T13:05:00Z';
jest.mock('expo-router', () => ({
	useRouter: () => ({ replace: mockReplace, push: mockPush }),
	useSegments: () => mockSegments,
	useGlobalSearchParams: () => ({}),
}));
jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));
jest.mock('@wcpos/query/local-data-reset', () => ({
	clearLocalDataNow: jest.fn(),
	scheduleLocalDataReset: jest.fn(),
}));
jest.mock('../../../../utils/reload-app', () => ({ reloadApp: jest.fn() }));
jest.mock('@wcpos/utils/platform', () => ({
	Platform: { OS: 'web', isWeb: true },
}));

const mockObserve = jest.fn((..._args: unknown[]) =>
	of({
		hits: [{ record: { payload: { total: '12.30' } } }, { record: { payload: { total: '7.70' } } }],
	})
);
jest.mock('../../../../../../query/src/engine-query', () => ({
	observeEngineQuery: (...args: unknown[]) => mockObserve(...args),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: (doc: unknown, pick: (doc: unknown) => unknown) => pick(doc),
	useQueryRuntime: () => ({ engine: 'engine', locale: 'en' }),
	observeCashierSalesTotal: jest.fn(
		jest.requireActual('../../../../../../query/src/reads/cashier-sales').observeCashierSalesTotal
	),
	observeOpenCartCount: jest.fn(
		jest.requireActual('../../../../../../query/src/reads/open-cart-count').observeOpenCartCount
	),
}));
jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => ({
		login: mockLogin,
		user: { uuid: 'user' },
		store: { timezone: mockStoreTimezone },
	}),
	useStoreSession: () => ({
		userDB: mockUserDB,
		storeDB: mockStoreDB,
		wpCredentials: {
			id: 7,
			uuid: 'current',
			display_name: 'Cashier',
			stores: mockStores,
			last_access: mockLastAccess,
		},
		switchStore: mockSwitch,
		store: { localID: 'store-a', id: mockStoreId, name: 'UK Store', price_num_decimals: 2 },
		site: {
			uuid: 'site',
			url: 'https://shop.example',
			wcpos_api_url: 'https://shop.example/wp-json/wcpos/v2/',
			wp_api_url: 'https://shop.example/wp-json/',
			populateResource: () => ({}),
		},
		logout: mockLogout,
	}),
}));
let mockT: (key: string, options?: Record<string, unknown>) => string = (key) => key;
jest.mock('../../../../contexts/translations', () => ({ useT: () => mockT }));
let mockAwaitingStore = 0;
const mockOpenOrdersHandle = { subscribe: () => () => {}, value: { count: 0, hits: [] } };
const mockUseOpenOrdersHandle = jest.fn((..._args: unknown[]) => mockOpenOrdersHandle);
jest.mock('../contexts/current-order/use-open-orders-handle', () => ({
	useOpenOrdersHandle: (...args: unknown[]) => mockUseOpenOrdersHandle(...args),
}));
jest.mock('../checkout/use-awaiting-store', () => ({
	useAwaitingStoreCount: () => mockAwaitingStore,
}));
jest.mock('../../../../hooks/use-local-date', () => ({
	convertUTCStringToLocalDate: (value: string) => new Date(value),
	convertLocalDateToUTCString: (date: Date) => date.toISOString().slice(0, -5),
}));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ format: String }),
}));
jest.mock('../../../auth/components/add-user-button', () => ({
	AddUserButton: () => <button data-testid="another-account">Another account…</button>,
}));
const mockBind = jest.fn();
const mockRefresh = jest.fn(async () => undefined);
const mockDirectory = [
	{
		id: 'A',
		name: 'Front counter',
		session: {
			id: 's',
			status: 'open',
			opened_at_gmt: '2026-10-28T09:02:00Z',
			opened_by: { id: 7, name: 'Amy' },
		},
	},
	{ id: 'back', name: 'Back office', last_closure: { number: 41 } },
];
let mockRegisters = mockDirectory;
let mockBindingStatus = 'bound';
jest.mock('../../../../services/register/use-register-binding', () => ({
	useRegisterDirectory: () => ({
		registers: mockTargetKnown ? [{ id: 'B', name: 'Market till' }] : [],
		registerId: null,
	}),
	useRegisterBinding: () => ({
		registers: mockRegisters,
		registerName: 'Front counter',
		registerId: 'A',
		status: mockBindingStatus,
		bind: mockBind,
		refresh: mockRefresh,
	}),
}));
let mockRegisterData: RegisterDocument;
const mockRegisterDoc = {
	toJSON: () => ({ data: mockRegisterData }),
	incrementalModify: async (fn: (data: RegisterDocument) => RegisterDocument) => {
		mockRegisterData = fn(mockRegisterData);
		mockRegisterSource.next(mockRegisterDoc);
		return mockRegisterDoc;
	},
};
const mockRegisterSource = new BehaviorSubject(mockRegisterDoc);
const mockUserDB = {
	getLocal: async () => mockRegisterDoc,
	getLocal$: () => mockRegisterSource,
} as unknown as UserDatabase;
beforeEach(async () => {
	mockRegisterData = { id: 'device', name: 'Device', platform: 'web', created_at: '', sites: {} };
	await readRegister(mockUserDB);
	mockBind.mockClear();
	mockRefresh.mockClear();
});
jest.mock('../contexts/overlay-side', () => ({ usePanelSide: () => mockCartSide }));

jest.mock('@wcpos/components/dialog', () => {
	function Box({ children }: { children: React.ReactNode }) {
		return <div>{children}</div>;
	}
	return {
		Dialog: ({
			children,
			onOpenChange,
		}: React.PropsWithChildren<{ onOpenChange: (open: boolean) => void }>) => (
			<div>
				<button data-testid="dismiss" onClick={() => onOpenChange(false)} />
				{children}
			</div>
		),
		DialogContent: ({
			children,
			side,
			testID,
		}: React.PropsWithChildren<{ side: string; testID: string }>) => (
			<div data-testid={testID} data-side={side}>
				{children}
			</div>
		),
		DialogDescription: ({ children, testID }: React.PropsWithChildren<{ testID: string }>) => (
			<div data-testid={testID}>{children}</div>
		),
		DialogHeader: Box,
		DialogTitle: Box,
		DialogBody: Box,
		DialogFooter: jest.requireActual('../../../../../jest/footer.test-utils').DialogFooter,
	};
});
jest.mock('@wcpos/components/text', () => ({
	...jest.requireActual('@wcpos/components/text'),
	Text: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
jest.mock('@wcpos/components/suspense', () => ({
	Suspense: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

it('switches credentials without retaining the previous cashier authentication override', async () => {
	requestStateManager.setRefreshedToken('previous-cashier-token');
	render(<UserSheet open onOpenChange={jest.fn()} />);
	fireEvent.click(screen.getByTestId('user-sheet-user-other'));
	fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
	await waitFor(() =>
		expect(mockLogin).toHaveBeenCalledWith({
			siteID: 'site',
			wpCredentialsID: 'other',
			storeID: 'other-store',
		})
	);
	expect(requestStateManager.getRefreshedToken()).toBeNull();
	// A login with this store already linked hands over without asking the store.
	expect(mockCashierHttp.get).not.toHaveBeenCalled();
});
afterEach(() => requestStateManager.reset());

// "Another account…" saves a login with no stores linked; only the connect screen read its
// cashier profile, so the hand-over signed the outgoing cashier out of WordPress (2026-11-22).
describe('handing the till to a login this device has not validated', () => {
	const other = mockCredentials[1] as Record<string, unknown>;
	beforeEach(() => {
		mockT = createTestT();
		mockOtherStores = [];
		Object.assign(other, { id: 9, access_token: 'other-token' });
		mockCashierHttp.get.mockReset();
		mockRecordCashierProfile.mockReset();
		mockLogin.mockClear();
		mockLogout.mockClear();
		mockReplace.mockClear();
		mockLogError.mockClear();
		jest.mocked(Toast.show).mockClear();
	});
	afterEach(() => {
		mockT = (key) => key;
		mockOnline = true;
		mockOtherStores = [{ id: 2, localID: 'other-store' }];
		delete other.id;
		delete other.access_token;
	});
	const handOver = async () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-user-other'));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
	};
	const expectRefusedInPlace = () => {
		expect(mockLogout).not.toHaveBeenCalled();
		expect(mockReplace).not.toHaveBeenCalled();
		expect(mockLogin).not.toHaveBeenCalled();
	};

	const profile = { id: 9, stores: [{ id: 2 }] };
	it.each([
		['a JSON body', profile],
		["another plugin's text before the JSON", `<br />Notice: x<br />${JSON.stringify(profile)}`],
	])(
		'reads its cashier profile with its own token (%s), links the stores, then hands over',
		async (_, body) => {
			// The outgoing session's auth hold does not stop the incoming login's own read.
			requestStateManager.setAuthFailed(true);
			mockCashierHttp.get.mockResolvedValue({ status: 200, data: body });
			mockRecordCashierProfile.mockImplementation(async () => {
				mockOtherStores = [{ id: 2, localID: 'other-store' }];
			});
			await handOver();
			const [endpoint, config] = mockCashierHttp.get.mock.calls[0];
			expect(endpoint).toBe('https://shop.example/wp-json/wcpos/v2/cashier/9');
			expect(config.wcposPreamble).toMatchObject({
				purpose: 'cashier',
				accessToken: 'other-token',
			});
			expect(config.unauthenticated).toBe(true);
			expect(mockRecordCashierProfile).toHaveBeenCalledWith(mockUserDB, other, profile, {
				userUuid: 'user',
				siteUuid: 'site',
				registry: false,
			});
			expect(mockLogin).toHaveBeenCalledWith({
				siteID: 'site',
				wpCredentialsID: 'other',
				storeID: 'other-store',
			});
			expect(mockLogout).not.toHaveBeenCalled();
		}
	);

	it('refuses in place, the outgoing cashier still signed in, when this store is not theirs', async () => {
		requestStateManager.setRefreshedToken('outgoing-token');
		requestStateManager.setAuthFailed(true);
		mockCashierHttp.get.mockResolvedValue({ status: 200, data: { id: 9, stores: [{ id: 5 }] } });
		mockRecordCashierProfile.mockImplementation(async () => {
			mockOtherStores = [{ id: 5, localID: 'their-store' }];
		});
		await handOver();
		expect(mockRecordCashierProfile).toHaveBeenCalledTimes(1);
		expectRefusedInPlace();
		// The outgoing session is left exactly as it was.
		expect(requestStateManager.getRefreshedToken()).toBe('outgoing-token');
		expect(requestStateManager.isAuthFailed()).toBe(true);
		expect(Toast.show).toHaveBeenCalledWith({ text1: 'No stores for this user', type: 'warning' });
	});

	it('refuses in place when the store will not answer for the login', async () => {
		mockCashierHttp.get.mockRejectedValue(
			Object.assign(new Error('Request failed with status code 403'), {
				isAxiosError: true,
				response: { status: 403 },
			})
		);
		await handOver();
		expect(mockRecordCashierProfile).not.toHaveBeenCalled();
		expectRefusedInPlace();
		expect(mockLogError).toHaveBeenCalledTimes(1);
		// What the store answered, not an unexpected error.
		expect(mockLogError.mock.calls[0][1]).toMatchObject({ code: 'AUTH201', showToast: true });
	});

	it('offline: refuses in place without asking the store', async () => {
		mockOnline = false;
		await handOver();
		expect(mockCashierHttp.get).not.toHaveBeenCalled();
		expectRefusedInPlace();
		expect(Toast.show).toHaveBeenCalledWith({
			text1: 'Needs the store to switch',
			type: 'warning',
		});
	});
});

it.each([
	[2, '2'],
	[0, 'woocommerce-pos'],
] as const)(
	'sums local completed orders for store %s and device-local day',
	async (storeId, posStoreId) => {
		mockStoreId = storeId;
		mockObserve.mockClear();
		const { result } = renderHook(() => useSalesToday());
		await waitFor(() => expect(result.current).toEqual({ total: 20, count: 2 }));
		const descriptor = mockObserve.mock.calls[0][1] as { selector: { date_created_gmt: unknown } };
		expect(descriptor).toMatchObject({
			collection: 'orders',
			selector: {
				status: 'completed',
				posUserId: '7',
				posStoreId,
			},
		});
		const today = new Date();
		const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
		const end = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
		expect(descriptor.selector.date_created_gmt).toEqual({
			$gte: start.toISOString().slice(0, -5),
			$lt: end.toISOString().slice(0, -5),
		});
	}
);

it('keeps only the WordPress admin and desktop links beside the till actions', () => {
	const { openExternalURL } = jest.requireMock('@wcpos/utils/open-external-url');
	render(<UserSheet open onOpenChange={jest.fn()} />);
	// Settings and Support are the drawer's; the local reset lives in Settings (Paul, 2026-10-23).
	expect(screen.queryByTestId('user-sheet-settings')).toBeNull();
	expect(screen.queryByTestId('user-sheet-support')).toBeNull();
	expect(screen.queryByTestId('user-sheet-clear-local-data')).toBeNull();
	expect(screen.getByTestId('user-sheet-sign-out')).toBeTruthy();
	const foot = screen.getByTestId('user-sheet-foot');
	expect(foot.contains(screen.getByTestId('user-sheet-wp-admin'))).toBe(true);
	expect(foot.lastElementChild).toBe(screen.getByTestId('user-sheet-desktop-app'));
	expect(foot.parentElement).toBe(screen.getByTestId('user-sheet'));
	expect(foot.nextElementSibling?.contains(screen.getByTestId('user-sheet-sign-out'))).toBe(true);
	fireEvent.click(screen.getByTestId('user-sheet-wp-admin'));
	expect(openExternalURL).toHaveBeenCalledWith('https://shop.example/wp-admin');
	fireEvent.click(screen.getByTestId('user-sheet-desktop-app'));
	expect(openExternalURL).toHaveBeenCalledWith('https://github.com/wcpos/electron/releases');
});

it('omits the desktop download and WordPress admin on native', () => {
	const { Platform } = jest.requireMock('@wcpos/utils/platform');
	Platform.isWeb = false;
	try {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('user-sheet-desktop-app')).toBeNull();
		expect(screen.queryByTestId('user-sheet-wp-admin')).toBeNull();
	} finally {
		Platform.isWeb = true;
	}
});

let mockCart:
	| {
			payload: {
				status?: string;
				meta_data: { key: string; value: string }[];
				line_items?: { product_id: number }[];
			};
	  }
	| undefined = {
	payload: { meta_data: [] as { key: string; value: string }[] },
};
jest.mock('../contexts/current-order/context', () => ({
	useCurrentOrderOptional: () => mockCart,
}));
// Undefined is the rail variant: outside CurrentOrderProvider, switching fails closed.
it.each([true, false, undefined])('guards cart and rail switching: %s', async (attributed) => {
	mockCart =
		attributed === undefined
			? undefined
			: {
					payload: {
						meta_data: attributed ? [{ key: '_wcpos_register', value: 'A' }] : [],
						line_items: attributed ? [{ product_id: 1 }] : [],
					},
				};
	const blocked = attributed !== false;
	const switchRegister = mockBind;
	render(<UserSheet open onOpenChange={jest.fn()} />);
	const button = screen.getByTestId('user-sheet-register-switch');
	expect(button.getAttribute('aria-disabled') === 'true').toBe(blocked);
	// The rail's sheet has no cart to finish: its reason is that the switch is not available here.
	const reason =
		attributed === undefined
			? 'register.switch_register_unavailable_here'
			: 'register.switch_register_blocked_cart';
	expect(screen.getByTestId('user-sheet-row-register').textContent?.includes(reason)).toBe(blocked);

	fireEvent.click(button);
	if (!blocked) {
		fireEvent.click(screen.getByTestId('user-sheet-register-back'));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
	}
	expect(switchRegister).toHaveBeenCalledTimes(blocked ? 0 : 1);
});

it('allows switching from an empty attributed template', async () => {
	mockCart = {
		payload: { status: 'pos-open', meta_data: [{ key: '_wcpos_register', value: 'A' }] },
	};
	const switchRegister = mockBind;
	render(<UserSheet open onOpenChange={jest.fn()} />);
	const button = screen.getByTestId('user-sheet-register-switch');
	expect(button.getAttribute('aria-disabled')).not.toBe('true');
	expect(screen.queryByText('register.switch_register_blocked_cart')).toBeNull();
	fireEvent.click(button);
	fireEvent.click(screen.getByTestId('user-sheet-register-back'));
	await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
	expect(switchRegister).toHaveBeenCalledTimes(1);
});

it.each(['pos-partial', 'ledger'])(
	'blocks a line-empty attributed cart with %s payment state',
	(state) => {
		mockCart = {
			payload: {
				status: state === 'pos-partial' ? state : 'pos-open',
				meta_data: [{ key: '_wcpos_register', value: 'A' }],
			},
		};
		if (state === 'ledger')
			mockCart.payload.meta_data.push({
				key: LEDGER_META_KEY,
				value: JSON.stringify({
					schema: 1,
					payments: [{ id: 'p1', amount: '50', method: 'cash', status: 'captured' }],
				}),
			});
		const switchRegister = mockBind;
		render(<UserSheet open onOpenChange={jest.fn()} />);
		const button = screen.getByTestId('user-sheet-register-switch');
		expect(button.getAttribute('aria-disabled')).toBe('true');
		expect(screen.getByTestId('user-sheet-row-register').textContent).toContain(
			'register.switch_register_blocked_cart'
		);
		fireEvent.click(button);
		expect(switchRegister).not.toHaveBeenCalled();
	}
);

describe('store band', () => {
	beforeEach(() => {
		mockStores = ['store-a', 'store-b'];
		mockSwitch.mockClear();
		mockReplace.mockClear();
	});
	afterEach(() => {
		mockStores = ['store-a'];
		mockSwitching = false;
	});
	it('offers no store band on a login with one store', () => {
		mockStores = ['store-a'];
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('user-sheet-store-band')).toBeNull();
		expect(screen.queryByTestId('user-sheet-store-switch')).toBeNull();
		expect(screen.getByTestId('user-sheet-row-store').textContent).toContain('UK Store');
	});
	it('lists the other stores in the Store band when the login has more', () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('user-sheet-store-band')).toBeNull();
		fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
		expect(screen.getByTestId('user-sheet-store-store-a').getAttribute('aria-checked')).toBe(
			'true'
		);
		expect(screen.getByTestId('user-sheet-store-store-a').getAttribute('aria-disabled')).toBe(
			'true'
		);
		expect(screen.getByTestId('user-sheet-store-store-b')).toBeTruthy();
		fireEvent.click(screen.getByTestId('user-sheet-store-store-a'));
		expect(screen.queryByTestId('switch-confirm')).toBeNull();
	});
	it('switches to the chosen store from the band', async () => {
		const onOpenChange = jest.fn();
		render(<UserSheet open onOpenChange={onOpenChange} />);
		fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
		await act(async () => fireEvent.click(screen.getByTestId('user-sheet-store-store-b')));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(mockSwitch).toHaveBeenCalledWith(expect.objectContaining({ localID: 'store-b' }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
	it('blocks the app and refuses dismissal while a switch is hydrating', () => {
		mockSwitching = true;
		const onOpenChange = jest.fn();
		render(<UserSheet open onOpenChange={onOpenChange} />);
		expect(screen.getByTestId('store-switch-overlay')).toBeTruthy();
		fireEvent.click(screen.getByTestId('dismiss'));
		expect(onOpenChange).not.toHaveBeenCalled();
		const row = screen.getByTestId('user-sheet-store-switch');
		expect(row.getAttribute('aria-disabled')).toBe('true');
		fireEvent.click(row);
		expect(mockSwitch).not.toHaveBeenCalled();
	});
	it('holds every other session-changing action while a switch is hydrating', () => {
		mockSwitching = true;
		render(<UserSheet open onOpenChange={jest.fn()} />);
		const other = screen.getByTestId('user-sheet-user-other');
		expect(other.getAttribute('aria-disabled')).toBe('true');
		fireEvent.click(other);
		expect(mockLogin).not.toHaveBeenCalled();
		expect(screen.getByTestId('user-sheet-register-switch').getAttribute('aria-disabled')).toBe(
			'true'
		);
		fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
		expect(mockBind).not.toHaveBeenCalled();
		const signOut = screen.getByTestId('user-sheet-sign-out') as HTMLButtonElement;
		expect(signOut.disabled).toBe(true);
		mockLogout.mockClear();
		fireEvent.click(signOut);
		expect(mockLogout).not.toHaveBeenCalled();
	});
	it('holds the store band while a cashier switch is in flight', async () => {
		let finish: () => void = () => {};
		mockLogin.mockClear();
		mockLogin.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
		const storeId = mockStoreId;
		mockStoreId = 2;
		try {
			render(<UserSheet open onOpenChange={jest.fn()} />);
			await act(async () => fireEvent.click(screen.getByTestId('user-sheet-user-other')));
			await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
			await waitFor(() => expect(mockLogin).toHaveBeenCalledTimes(1));
			const row = screen.getByTestId('user-sheet-store-switch');
			expect(row.getAttribute('aria-disabled')).toBe('true');
			fireEvent.click(row);
			expect(mockSwitch).not.toHaveBeenCalled();
			await act(async () => finish());
			expect(row.getAttribute('aria-disabled')).not.toBe('true');
		} finally {
			mockStoreId = storeId;
		}
	});
	it('holds the store band while a register bind is pending', async () => {
		let finish: () => void = () => {};
		mockBind.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
		const cart = mockCart;
		mockCart = { payload: { meta_data: [] } };
		try {
			render(<UserSheet open onOpenChange={jest.fn()} />);
			fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
			await act(async () => fireEvent.click(screen.getByTestId('user-sheet-register-back')));
			await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
			expect(mockBind).toHaveBeenCalledWith('back');
			fireEvent.click(screen.getByTestId('user-sheet-pane-back'));
			const row = screen.getByTestId('user-sheet-store-switch');
			expect(row.getAttribute('aria-disabled')).toBe('true');
			fireEvent.click(row);
			expect(mockSwitch).not.toHaveBeenCalled();
			await act(async () => finish());
			expect(row.getAttribute('aria-disabled')).not.toBe('true');
		} finally {
			mockCart = cart;
		}
	});
	it('keeps the sheet open and shows a toast when hydration fails', async () => {
		mockSwitch.mockRejectedValueOnce(new Error('hydration failed'));
		const onOpenChange = jest.fn();
		render(<UserSheet open onOpenChange={onOpenChange} />);
		fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
		await act(async () => fireEvent.click(screen.getByTestId('user-sheet-store-store-b')));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(mockReplace).not.toHaveBeenCalled();
		expect(Toast.show).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
		expect(screen.getByTestId('user-sheet')).toBeTruthy();
		expect(screen.queryByTestId('store-switch-overlay')).toBeNull();
	});
	it('keeps the sheet open, with no navigation or second toast, when the switch is refused', async () => {
		// switchStore resolves false for an incomplete target session; AUTH131 has told the cashier.
		mockSwitch.mockResolvedValueOnce(false);
		jest.mocked(Toast.show).mockClear();
		const onOpenChange = jest.fn();
		render(<UserSheet open onOpenChange={onOpenChange} />);
		fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
		await act(async () => fireEvent.click(screen.getByTestId('user-sheet-store-store-b')));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(mockSwitch).toHaveBeenCalledWith(expect.objectContaining({ localID: 'store-b' }));
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(mockReplace).not.toHaveBeenCalled();
		expect(Toast.show).not.toHaveBeenCalled();
		expect(screen.getByTestId('user-sheet')).toBeTruthy();
	});
});

it('uses the store day, re-subscribes at store midnight and cleans up its timer', async () => {
	jest.useFakeTimers();
	jest.setSystemTime(new Date('2026-10-25T10:59:59Z'));
	mockStoreTimezone = 'Pacific/Pago_Pago';
	mockObserve.mockClear();
	try {
		const { unmount } = renderHook(() => useSalesToday());
		expect(mockObserve).toHaveBeenCalledTimes(1);
		const { observeCashierSalesTotal } = jest.requireMock('@wcpos/query');
		expect(observeCashierSalesTotal).toHaveBeenLastCalledWith(
			'engine',
			expect.objectContaining({ fromGmt: '2026-10-24T11:00:00', toGmt: '2026-10-25T11:00:00' })
		);
		await act(async () => {
			jest.advanceTimersByTime(1001);
		});
		expect(mockObserve).toHaveBeenCalledTimes(2);
		const descriptor = mockObserve.mock.calls[1][1] as { selector: { date_created_gmt: unknown } };
		expect(descriptor.selector.date_created_gmt).toEqual({
			$gte: '2026-10-25T11:00:00',
			$lt: '2026-10-26T11:00:00',
		});
		await act(async () => {
			jest.advanceTimersByTime(new Date('2026-10-26T11:00:00Z').getTime() - Date.now());
		});
		expect(mockObserve).toHaveBeenCalledTimes(3);
		expect(mockObserve.mock.calls[2][1]).toMatchObject({
			selector: {
				date_created_gmt: {
					$gte: '2026-10-26T11:00:00',
					$lt: '2026-10-27T11:00:00',
				},
			},
		});
		unmount();
		// Async React act queues microtasks; they are not the midnight timer.
		jest.runAllTicks();
		expect(jest.getTimerCount()).toBe(0);
	} finally {
		mockStoreTimezone = undefined;
		jest.useRealTimers();
	}
});

describe('awaiting store', () => {
	beforeEach(() => {
		mockT = createTestT();
	});
	afterEach(() => {
		mockAwaitingStore = 0;
		mockT = (key) => key;
	});

	it('shows nothing when the store has heard every sale', () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('user-sheet-awaiting-store')).toBeNull();
	});

	it('tells the cashier the sale is kept for them on this till', () => {
		mockAwaitingStore = 1;
		render(<UserSheet open onOpenChange={jest.fn()} />);
		const row = screen.getByTestId('user-sheet-awaiting-store');
		expect(row.textContent).toContain('Awaiting store');
		expect(row.textContent).toContain('1 sale');
		expect(row.textContent).not.toContain('1 sales');
		expect(row.textContent).toContain('Sent when you are signed in online.');
	});

	it('counts several sales', () => {
		mockAwaitingStore = 3;
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('user-sheet-awaiting-store').textContent).toContain('3 sales');
	});
});

describe('side and header', () => {
	afterEach(() => {
		mockT = (key) => key;
		mockSegments = ['(app)', '(drawer)', '(pos)'];
		mockStoreTimezone = undefined;
	});
	it('comes from the right on every screen, whichever host portals it and wherever the cart sits', () => {
		mockCartSide = 'left';
		let r = render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('user-sheet').getAttribute('data-side')).toBe('right');
		r.unmount();
		r = render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('user-sheet').getAttribute('data-side')).toBe('right');
		r.unmount();
		mockSegments = ['(app)', '(drawer)', 'orders'];
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('user-sheet').getAttribute('data-side')).toBe('right');
	});
	it.each([
		['2026-10-28T16:25:00Z', 'UK Store · Front counter · since 13:05 · 3 h 20 m'],
		['2026-10-28T13:25:00Z', 'UK Store · Front counter · since 13:05 · 20 m'],
	])(
		'describes the cashier by store, register, sign-in time and time on the till (now %s)',
		(now, line) => {
			mockT = createTestT();
			mockStoreTimezone = 'UTC';
			jest.useFakeTimers({ now: new Date(now) });
			try {
				render(<UserSheet open onOpenChange={jest.fn()} />);
				expect(screen.getByTestId('user-sheet-description').textContent).toBe(line);
			} finally {
				jest.useRealTimers();
			}
		}
	);
	it('drops the sign-in time when the credential carries an unreadable stamp', () => {
		mockT = createTestT();
		mockLastAccess = 'not a date';
		try {
			render(<UserSheet open onOpenChange={jest.fn()} />);
			expect(screen.getByTestId('user-sheet-description').textContent).toBe(
				'UK Store · Front counter'
			);
		} finally {
			mockLastAccess = '2026-10-28T13:05:00Z';
		}
	});
});

let mockDrawer = {
	session: {
		id: 'source',
		opened_at_gmt: '2026-10-28T09:02:00Z',
		opened_by: 7,
		status: 'open',
	} as {
		id: string;
		opened_at_gmt: string;
		opened_by: number;
		status: string;
	} | null,
	expected: { cash: 345.03 },
	figuresPending: false,
	blind: false,
	salesCount: 3,
	lastClosure: null as { number: number; server_number?: number | null } | null,
	binding: { status: 'bound', registerName: 'Front counter', registerId: 'A' },
	countingHere: false,
	countingBy: null as { id: number; name: string | null; at: string | null } | null,
	loaded: true,
	canManageCash: true,
	actions: { startCounting: jest.fn(async () => {}) },
};
jest.mock('../../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => {
		const { deriveRegisterAllowed, deriveRegisterState } = jest.requireActual(
			'../../../../services/register-session/register-state'
		);
		const facts = {
			binding: {
				status: mockDrawer.binding.status,
				failed: false,
				retrying: (mockDrawer.binding as { retrying?: false | 'none' }).retrying ?? false,
			},
			sessionsOn: true,
			loaded: mockDrawer.loaded,
			session: mockDrawer.session,
			countingHere: mockDrawer.countingHere,
			refusedClose: !!(mockDrawer as { refusedClose?: boolean }).refusedClose,
		};
		return {
			...mockDrawer,
			state: deriveRegisterState(facts),
			allowed: deriveRegisterAllowed({
				...facts,
				canManageCash: mockDrawer.canManageCash,
				figuresPending: mockDrawer.figuresPending,
				sessionUnreachable: false,
			}),
		};
	},
}));
describe('drawer door', () => {
	const onOpenChange = jest.fn();
	beforeEach(() => {
		mockT = createTestT();
		onOpenChange.mockClear();
		mockPush.mockClear();
	});
	afterEach(() => {
		mockT = (key) => key;
		mockDrawer.figuresPending = false;
		mockDrawer.blind = false;
		mockDrawer.binding.status = 'bound';
		mockDrawer.loaded = true;
	});
	it('shows the drawer as a door and opens the register panel on the POS', () => {
		const onOpenRegister = jest.fn();
		render(<UserSheet open onOpenChange={onOpenChange} onOpenRegister={onOpenRegister} />);
		expect(screen.getByTestId('user-sheet-drawer').textContent).toContain('345.03');
		fireEvent.click(screen.getByTestId('user-sheet-drawer'));
		expect(onOpenRegister).toHaveBeenCalled();
		expect(onOpenChange).toHaveBeenLastCalledWith(false);
	});
	// The one door to the register (Paul, 2026-10-29) reads as one: the row's chevron. The confirm's
	// tile only shows, so it has none.
	it('the door carries a chevron; the tile with no door does not', () => {
		const { unmount } = render(<UserSheet open onOpenChange={onOpenChange} />);
		const chevron = '[data-icon="chevronRight"]';
		expect(screen.getByTestId('user-sheet-drawer').querySelector(chevron)).not.toBeNull();
		unmount();
		render(<DrawerTile label="Drawer stays at" />);
		expect(screen.getByTestId('user-sheet-drawer').querySelector(chevron)).toBeNull();
	});
	it('shows the open verbs and returns to the count while counting here', () => {
		const previous = { ...mockDrawer };
		const timezone = mockStoreTimezone;
		mockStoreTimezone = 'UTC';
		const onOpenRegister = jest.fn();
		const sheet = <UserSheet open onOpenChange={onOpenChange} onOpenRegister={onOpenRegister} />;
		try {
			const { rerender } = render(sheet);
			expect(screen.getByTestId('user-sheet-drawer-verbs').textContent).toBe(
				'Pay in · Pay out · Close register'
			);
			fireEvent.click(screen.getByTestId('user-sheet-drawer'));
			expect(onOpenRegister).toHaveBeenLastCalledWith('register');
			mockDrawer = {
				...mockDrawer,
				countingHere: true,
				countingBy: {
					id: 7,
					name: 'Cashier',
					at: '2026-10-30T13:05:00Z',
				},
			};
			rerender(<UserSheet open onOpenChange={onOpenChange} onOpenRegister={onOpenRegister} />);
			expect(screen.getByTestId('user-sheet-drawer-verbs').textContent).toBe(
				'Counting since 13:05 · back to the count'
			);
			fireEvent.click(screen.getByTestId('user-sheet-drawer'));
			expect(onOpenRegister).toHaveBeenLastCalledWith('count');
			mockDrawer = { ...mockDrawer, countingBy: null };
			rerender(<UserSheet open onOpenChange={onOpenChange} onOpenRegister={onOpenRegister} />);
			expect(screen.getByTestId('user-sheet-drawer-verbs').textContent).toBe(
				'Counting since — · back to the count'
			);
		} finally {
			mockDrawer = previous;
			mockStoreTimezone = timezone;
		}
	});
	it('the drawer door never navigates', () => {
		mockSegments = ['(app)', '(drawer)', 'orders'];
		render(<UserSheet open onOpenChange={onOpenChange} />);
		fireEvent.click(screen.getByTestId('user-sheet-drawer'));
		expect(mockPush).not.toHaveBeenCalled();
		expect(onOpenChange).toHaveBeenLastCalledWith(false);
		mockSegments = ['(app)', '(drawer)', '(pos)'];
	});
	it("opening the sheet before a seeded session's first refresh shows the drawer as unknown", () => {
		mockDrawer.figuresPending = true;
		render(<UserSheet open onOpenChange={onOpenChange} />);
		expect(screen.getByTestId('user-sheet-drawer').textContent).toContain('—');
		expect(screen.getByTestId('user-sheet-drawer').textContent).toContain(
			'Figures arrive with the next sync'
		);
	});
	it('says the register is closed with its last closure when there is no session', () => {
		const session = mockDrawer.session;
		Object.assign(mockDrawer, { session: null, lastClosure: { number: 12 } });
		render(<UserSheet open onOpenChange={onOpenChange} />);
		expect(screen.getByTestId('user-sheet-drawer').textContent).toContain(
			'Register closed · last closure 12'
		);
		Object.assign(mockDrawer, { session, lastClosure: null });
	});
	it('shows the acknowledged closure number over the provisional one', () => {
		const session = mockDrawer.session;
		Object.assign(mockDrawer, { session: null, lastClosure: { number: 12, server_number: 58 } });
		try {
			render(<UserSheet open onOpenChange={onOpenChange} />);
			expect(screen.getByTestId('user-sheet-drawer').textContent).toContain(
				'Register closed · last closure 58'
			);
		} finally {
			Object.assign(mockDrawer, { session, lastClosure: null });
		}
	});
	it('offers no drawer door when the register panel has no session or closure to show', () => {
		const session = mockDrawer.session;
		Object.assign(mockDrawer, { session: null, lastClosure: null });
		try {
			render(<UserSheet open onOpenChange={onOpenChange} />);
			expect(screen.queryByTestId('user-sheet-drawer')).toBeNull();
		} finally {
			Object.assign(mockDrawer, { session });
		}
	});
	it('shows only the sales count to a blind cashier', () => {
		mockDrawer.blind = true;
		render(<UserSheet open onOpenChange={onOpenChange} />);
		expect(screen.getByTestId('user-sheet-drawer').textContent).toContain('3 sales');
		expect(screen.getByTestId('user-sheet-drawer').textContent).not.toContain('345.03');
	});
	it('has no drawer tile while unbound', () => {
		mockDrawer.binding.status = 'unbound';
		render(<UserSheet open onOpenChange={onOpenChange} />);
		expect(screen.queryByTestId('user-sheet-drawer')).toBeNull();
	});
});

it('lists other saved cashiers without a choice gutter and keeps the current cashier in the header', () => {
	render(<UserSheet open onOpenChange={jest.fn()} />);
	expect(screen.queryByTestId('user-sheet-cashier-current')).toBeNull();
	expect(screen.getByText('Cashier')).toBeTruthy();
	expect(screen.getByTestId('user-sheet-user-other').getAttribute('aria-checked')).toBeNull();
	expect(screen.getByTestId('user-sheet-user-other').getAttribute('aria-disabled')).not.toBe(
		'true'
	);
});

it("names each other cashier's open carts on this till, nothing when none", async () => {
	const saved = mockCredentials.splice(1);
	mockCredentials.push(
		{ uuid: 'maria', id: 8, display_name: 'Maria' } as never,
		{ uuid: 'sam', id: 9, display_name: 'Sam' } as never
	);
	const previousStore = mockStoreId;
	mockStoreId = 2;
	mockT = createTestT();
	const defaultObserve = mockObserve.getMockImplementation()!;
	mockObserve.mockImplementation((...args: unknown[]) => {
		const { selector } = args[1] as { selector: { posUserId?: string } };
		if (selector.posUserId === '8')
			return of({ hits: Array(2).fill({ record: { payload: { total: '0' } } }) });
		if (selector.posUserId === '9') return of({ hits: [] });
		return defaultObserve(...args);
	});
	mockUseOpenOrdersHandle.mockClear();
	const { observeOpenCartCount } = jest.requireMock('@wcpos/query');
	observeOpenCartCount.mockClear();
	try {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		await waitFor(() =>
			expect(screen.getByTestId('user-sheet-user-maria').textContent).toContain('2 open carts')
		);
		expect(screen.getByTestId('user-sheet-user-sam').textContent).not.toContain('open cart');
		expect(observeOpenCartCount).toHaveBeenCalledWith('engine', {
			cashierId: 8,
			storeId: 2,
			registerId: 'A',
		});
		expect(observeOpenCartCount).toHaveBeenCalledWith('engine', {
			cashierId: 9,
			storeId: 2,
			registerId: 'A',
		});
		expect(mockUseOpenOrdersHandle).toHaveBeenCalled();
		for (const id of [8, 9])
			expect(mockUseOpenOrdersHandle).not.toHaveBeenCalledWith(
				id,
				expect.anything(),
				expect.anything()
			);
		for (const [cashierId] of mockUseOpenOrdersHandle.mock.calls) expect(cashierId).toBe(7);
	} finally {
		mockCredentials.splice(1, Infinity, ...saved);
		mockStoreId = previousStore;
		mockObserve.mockImplementation(defaultObserve);
		mockT = (key) => key;
	}
});

describe('register band', () => {
	beforeEach(() => {
		mockT = createTestT();
		mockCart = { payload: { meta_data: [] } };
		mockStoreTimezone = 'UTC';
	});
	afterEach(() => {
		mockRegisters = mockDirectory;
		mockBindingStatus = 'bound';
		mockT = (key) => key;
		mockStoreTimezone = undefined;
	});
	it('refreshes the directory each time the band opens', () => {
		const first = render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(mockRefresh).not.toHaveBeenCalled();
		fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
		expect(mockRefresh).toHaveBeenCalledTimes(1);
		first.unmount();
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
		expect(mockRefresh).toHaveBeenCalledTimes(2);
		fireEvent.click(screen.getByTestId('user-sheet-pane-back'));
		expect(screen.queryByTestId('user-sheet-register-band')).toBeNull();
		fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
		expect(mockRefresh).toHaveBeenCalledTimes(3);
		fireEvent.click(screen.getByTestId('dismiss'));
		expect(screen.queryByTestId('user-sheet-register-band')).toBeNull();
		expect(screen.getByTestId('user-sheet-row-register')).toBeTruthy();
	});
	it('offers no register band on a store with one register', () => {
		mockRegisters = [mockDirectory[0]];
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('user-sheet-register-band')).toBeNull();
		expect(screen.queryByTestId('user-sheet-row-register')).toBeNull();
	});
	it('leaves the unbound case to the cart picker', () => {
		mockBindingStatus = 'choose';
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.queryByTestId('user-sheet-register-band')).toBeNull();
		expect(screen.queryByTestId('user-sheet-row-register')).toBeNull();
	});
	it('lists each register with its live state and binds the tapped one', async () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
		expect(screen.queryByTestId('user-sheet-sign-out')).toBeNull();
		expect(screen.queryByTestId('user-sheet-foot')).toBeNull();
		expect(screen.getByTestId('dialog-footer-close')).toBeTruthy();
		expect(screen.getByTestId('user-sheet-register-A').textContent).toContain(
			'Open since 09:02 · Amy'
		);
		expect(screen.getByTestId('user-sheet-register-A').getAttribute('aria-checked')).toBe('true');
		expect(screen.getByTestId('user-sheet-register-A').getAttribute('aria-disabled')).toBe('true');
		expect(screen.getByTestId('user-sheet-register-back').textContent).toContain(
			'Closed · last closure #41'
		);
		fireEvent.click(screen.getByTestId('user-sheet-register-back'));
		fireEvent.click(screen.getByTestId('switch-confirm-confirm'));
		await waitFor(() => expect(mockBind).toHaveBeenCalledWith('back'));
		expect(screen.queryByTestId('user-sheet-register-band')).toBeNull();
		expect(screen.getByTestId('user-sheet-register-switch')).toBeTruthy();
	});
	it('follows the cache after the directory loaded: counting, then cleared', async () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
		await act(async () =>
			recordLiveSession(mockUserDB, 'site', 'A', {
				session_id: 's',
				status: 'counting',
				opened_at_gmt: '2026-10-28T09:02:00Z',
				opened_by: { id: 7, name: 'Amy' },
				acknowledged: true,
				expected_float: null,
				counted_float: null,
				business_day: null,
			})
		);
		expect(screen.getByTestId('user-sheet-register-A').textContent).toContain('Counting');
		await act(async () => recordLiveSession(mockUserDB, 'site', 'A', null));
		expect(screen.getByTestId('user-sheet-register-A').textContent).toContain(
			'Closed · last closure #—'
		);
	});
	it('disables the other registers with the reason while a cart is attributed, not the cashiers', () => {
		mockCart = {
			payload: {
				meta_data: [{ key: '_wcpos_register', value: 'A' }],
				line_items: [{ product_id: 1 }],
			},
		};
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('user-sheet-register-switch').getAttribute('aria-disabled')).toBe(
			'true'
		);
		expect(screen.getByTestId('user-sheet-row-register').textContent).toContain(
			'Finish or park the current sale'
		);
		expect(screen.getByTestId('user-sheet-user-other').getAttribute('aria-disabled')).not.toBe(
			'true'
		);
		// The pane says the reason once; every register row keeps its live state.
		const attributedCart = mockCart;
		mockCart = { payload: { meta_data: [] } };
		cleanup();
		const { rerender } = render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
		mockCart = attributedCart;
		rerender(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.getAllByTestId('user-sheet-pane-reason')).toHaveLength(1);
		expect(screen.getByTestId('user-sheet-pane-reason').textContent).toContain(
			'Finish or park the current sale'
		);
		expect(screen.getByTestId('user-sheet-register-A').textContent).toContain(
			'Open since 09:02 · Amy'
		);
		expect(screen.getByTestId('user-sheet-register-back').textContent).toContain(
			'Closed · last closure #41'
		);
		expect(screen.getByTestId('user-sheet-register-back').getAttribute('aria-disabled')).toBe(
			'true'
		);
		expect(screen.getByTestId('user-sheet-register-band').textContent).not.toContain(
			'Finish or park the current sale'
		);
	});
});

describe('switch confirmations and guards', () => {
	let previous: {
		storeId: typeof mockStoreId;
		cart: typeof mockCart;
		stores: typeof mockStores;
		drawer: typeof mockDrawer;
	};
	beforeEach(() => {
		previous = {
			storeId: mockStoreId,
			cart: mockCart,
			stores: mockStores,
			drawer: { ...mockDrawer },
		};
		mockStoreId = 2;
		mockCart = { payload: { meta_data: [] } };
		mockStores = ['store-a', 'store-b'];
		mockT = createTestT();
		mockLogin.mockClear();
		mockLogout.mockClear();
		mockDrawer.actions.startCounting.mockClear();
	});
	afterEach(() => {
		mockStoreId = previous.storeId;
		mockCart = previous.cart;
		mockStores = previous.stores;
		mockDrawer = previous.drawer;
		mockPaying = false;
		mockOnline = true;
		mockT = (key) => key;
	});
	it('asks before handing the till over, and runs the login on confirm', async () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-user-other'));
		expect(screen.getByTestId('switch-confirm')).toBeTruthy();
		expect(mockLogin).not.toHaveBeenCalled();
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(mockLogin).toHaveBeenCalledWith({
			siteID: 'site',
			wpCredentialsID: 'other',
			storeID: 'other-store',
		});
	});
	it('cancelling the confirm leaves everything as it was', () => {
		const close = jest.fn();
		render(<UserSheet open onOpenChange={close} />);
		fireEvent.click(screen.getByTestId('user-sheet-user-other'));
		fireEvent.click(screen.getByTestId('switch-confirm-cancel'));
		expect(screen.queryByTestId('switch-confirm')).toBeNull();
		expect(mockLogin).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
		expect(screen.getByTestId('user-sheet')).toBeTruthy();
	});
	it('holds every row and Sign out while a payment is in flight, and says why once', () => {
		const previous = mockPaying;
		mockPaying = true;
		try {
			const { rerender } = render(<UserSheet open onOpenChange={jest.fn()} />);
			expect(screen.queryByTestId('another-account')).toBeNull();
			expect(screen.getAllByTestId('user-sheet-hold')).toHaveLength(1);
			expect(screen.getByTestId('user-sheet-hold').textContent).toContain(
				'Finish the payment first'
			);
			for (const id of [
				'user-sheet-user-other',
				'user-sheet-store-switch',
				'user-sheet-register-switch',
			]) {
				expect(screen.getByTestId(id).getAttribute('aria-disabled')).toBe('true');
				fireEvent.click(screen.getByTestId(id));
			}
			expect((screen.getByTestId('user-sheet-sign-out') as HTMLButtonElement).disabled).toBe(true);
			expect(screen.queryByTestId('switch-confirm')).toBeNull();
			mockPaying = false;
			rerender(<UserSheet open onOpenChange={jest.fn()} />);
			expect(screen.queryByTestId('user-sheet-hold')).toBeNull();
			expect(screen.getByTestId('another-account')).toBeTruthy();
			for (const id of [
				'user-sheet-user-other',
				'user-sheet-store-switch',
				'user-sheet-register-switch',
			])
				expect(screen.getByTestId(id).getAttribute('aria-disabled')).not.toBe('true');
		} finally {
			mockPaying = previous;
		}
	});
	it('holds only the cashier rows while this device is counting', () => {
		const previous = mockDrawer.countingHere;
		mockDrawer.countingHere = true;
		try {
			render(<UserSheet open onOpenChange={jest.fn()} />);
			expect(screen.getByTestId('user-sheet-user-other').getAttribute('aria-disabled')).toBe(
				'true'
			);
			expect(screen.getByTestId('user-sheet-switch-user').textContent).toContain(
				'Finish or abandon the count first'
			);
			for (const id of ['user-sheet-store-switch', 'user-sheet-register-switch'])
				expect(screen.getByTestId(id).getAttribute('aria-disabled')).not.toBe('true');
		} finally {
			mockDrawer.countingHere = previous;
		}
	});
	// Row 10 of the register state table. Paul, 2026-12-08, asked whether the cashier sheet should
	// follow the cart when a close is refused while another till's count is in progress: "A". The
	// cart treats it as this till's count (#2016); the sheet shows the count in progress and holds
	// its rows, as for this till's own count (row 9).
	it.each([
		['row 9: this till counting', { countingHere: true }],
		['row 9: this till counting, a close refused', { countingHere: true, refusedClose: true }],
		['row 10: a close the store refused back at counting', { refusedClose: true }],
	])('%s: shows the count in progress and holds the cashier rows', (_label, facts) => {
		const previous = mockDrawer;
		const timezone = mockStoreTimezone;
		mockStoreTimezone = 'UTC';
		mockDrawer = {
			...mockDrawer,
			session: { ...mockDrawer.session!, status: 'counting' },
			countingHere: false,
			countingBy: { id: 7, name: 'Cashier', at: '2026-10-30T13:05:00Z' },
			...facts,
		} as typeof mockDrawer;
		const onOpenRegister = jest.fn();
		try {
			render(<UserSheet open onOpenChange={jest.fn()} onOpenRegister={onOpenRegister} />);
			expect(screen.getByTestId('user-sheet-drawer-verbs').textContent).toBe(
				'Counting since 13:05 · back to the count'
			);
			expect(screen.getByTestId('user-sheet-user-other').getAttribute('aria-disabled')).toBe(
				'true'
			);
			expect(screen.getByTestId('user-sheet-switch-user').textContent).toContain(
				'Finish or abandon the count first'
			);
			for (const id of ['user-sheet-store-switch', 'user-sheet-register-switch'])
				expect(screen.getByTestId(id).getAttribute('aria-disabled')).not.toBe('true');
			fireEvent.click(screen.getByTestId('user-sheet-drawer'));
			expect(onOpenRegister).toHaveBeenLastCalledWith('count');
		} finally {
			mockDrawer = previous;
			mockStoreTimezone = timezone;
		}
	});
	// Row 10's neighbours keep the open verbs, the register door and free rows: rows 8, 11 and 12,
	// and a refused close at counting while a directory retry runs (the gate, row 1).
	it.each([
		['row 8: a close refused back at open', { status: 'open' }, { refusedClose: true }],
		['row 11: another till counting', { status: 'counting' }, {}],
		['row 12: closed, closure unwritten', { status: 'closed' }, {}],
		['row 12: closed, close refused', { status: 'closed' }, { refusedClose: true }],
		[
			'a refused close at counting while a directory retry runs',
			{ status: 'counting' },
			{ refusedClose: true, binding: { ...mockDrawer.binding, retrying: 'none' } },
		],
	])('%s: open verbs, register door, rows free', (_label, session, facts) => {
		const previous = mockDrawer;
		mockDrawer = {
			...mockDrawer,
			session: { ...mockDrawer.session!, ...session },
			countingHere: false,
			...facts,
		} as typeof mockDrawer;
		const onOpenRegister = jest.fn();
		try {
			render(<UserSheet open onOpenChange={jest.fn()} onOpenRegister={onOpenRegister} />);
			expect(screen.getByTestId('user-sheet-drawer-verbs').textContent).toBe(
				'Pay in · Pay out · Close register'
			);
			expect(screen.getByTestId('user-sheet-user-other').getAttribute('aria-disabled')).not.toBe(
				'true'
			);
			expect(screen.getByTestId('user-sheet-switch-user').textContent).not.toContain(
				'Finish or abandon the count first'
			);
			fireEvent.click(screen.getByTestId('user-sheet-drawer'));
			expect(onOpenRegister).toHaveBeenLastCalledWith('register');
		} finally {
			mockDrawer = previous;
		}
	});
	it('offline: store rows are held and Another account is hidden, a saved cashier is not', async () => {
		const previous = mockOnline;
		mockOnline = false;
		try {
			render(<UserSheet open onOpenChange={jest.fn()} />);
			expect(screen.getByTestId('user-sheet-store-switch').getAttribute('aria-disabled')).toBe(
				'true'
			);
			expect(screen.getByTestId('user-sheet-row-store').textContent).toContain(
				'Needs the store to switch'
			);
			expect(screen.queryByTestId('another-account')).toBeNull();
			expect(screen.getByTestId('user-sheet-user-other').getAttribute('aria-disabled')).not.toBe(
				'true'
			);
			fireEvent.click(screen.getByTestId('user-sheet-user-other'));
			expect(screen.getByTestId('switch-confirm')).toBeTruthy();
			await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
			expect(mockLogin).toHaveBeenCalledTimes(1);
			// Going offline in the Switch store pane: the reason is said once, on the pane.
			mockOnline = true;
			cleanup();
			const { rerender } = render(<UserSheet open onOpenChange={jest.fn()} />);
			fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
			mockOnline = false;
			rerender(<UserSheet open onOpenChange={jest.fn()} />);
			expect(screen.getAllByTestId('user-sheet-pane-reason')).toHaveLength(1);
			expect(screen.getByTestId('user-sheet-pane-reason').textContent).toBe(
				'Needs the store to switch'
			);
			expect(screen.getByTestId('user-sheet-store-store-b').textContent).toBe('store-b');
			expect(screen.getByTestId('user-sheet-store-store-b').getAttribute('aria-disabled')).toBe(
				'true'
			);
		} finally {
			mockOnline = previous;
		}
	});
	it('Sign out with an open register asks to close first; Close register opens the count', async () => {
		const close = jest.fn();
		const onOpenRegister = jest.fn();
		render(<UserSheet open onOpenChange={close} onOpenRegister={onOpenRegister} />);
		fireEvent.click(screen.getByTestId('user-sheet-sign-out'));
		expect(screen.getByTestId('switch-confirm')).toBeTruthy();
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(mockDrawer.actions.startCounting).toHaveBeenCalledTimes(1);
		expect(onOpenRegister).toHaveBeenCalledWith('count');
		expect(close).toHaveBeenCalledWith(false);
		expect(mockLogout).not.toHaveBeenCalled();
	});
	it('a refused count keeps the sheet and says so; the register panel is not opened', async () => {
		const close = jest.fn();
		const onOpenRegister = jest.fn();
		mockDrawer.actions.startCounting.mockRejectedValueOnce(new Error('register_figures_pending'));
		render(<UserSheet open onOpenChange={close} onOpenRegister={onOpenRegister} />);
		fireEvent.click(screen.getByTestId('user-sheet-sign-out'));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(onOpenRegister).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalledWith(false);
		expect(mockLogError).toHaveBeenCalledWith(
			'The count could not start',
			expect.objectContaining({ showToast: true })
		);
		expect(mockLogout).not.toHaveBeenCalled();
	});
	it('Sign out anyway signs out', async () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-sign-out'));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-secondary')));
		expect(mockLogout).toHaveBeenCalledTimes(1);
		expect(mockDrawer.actions.startCounting).not.toHaveBeenCalled();
	});
	it('Sign out without the cash permission signs straight out', async () => {
		mockDrawer.canManageCash = false;
		try {
			render(<UserSheet open onOpenChange={jest.fn()} />);
			await act(async () => fireEvent.click(screen.getByTestId('user-sheet-sign-out')));
			expect(screen.queryByTestId('switch-confirm')).toBeNull();
			expect(mockLogout).toHaveBeenCalledTimes(1);
		} finally {
			mockDrawer.canManageCash = true;
		}
	});
	it('Sign out waits while a bound register is still loading, never treating it as closed', () => {
		Object.assign(mockDrawer, { session: null, loaded: false });
		render(<UserSheet open onOpenChange={jest.fn()} />);
		expect((screen.getByTestId('user-sheet-sign-out') as HTMLButtonElement).disabled).toBe(true);
		expect(mockLogout).not.toHaveBeenCalled();
	});
	it.each(['closed', 'closed but awaiting its closure write', 'unbound'])(
		'Sign out with the register %s signs out at once',
		async (state) => {
			if (state === 'closed') Object.assign(mockDrawer, { session: null });
			else if (state === 'closed but awaiting its closure write')
				Object.assign(mockDrawer, { session: { ...mockDrawer.session, status: 'closed' } });
			else mockDrawer.binding = { ...mockDrawer.binding, status: 'choose' };
			render(<UserSheet open onOpenChange={jest.fn()} />);
			await act(async () => fireEvent.click(screen.getByTestId('user-sheet-sign-out')));
			expect(mockLogout).toHaveBeenCalledTimes(1);
			expect(screen.queryByTestId('switch-confirm')).toBeNull();
		}
	);
});

it('the Register band names the current counter only when the plugin supplies one', () => {
	const previous = mockDrawer,
		previousRegisters = mockRegisters,
		previousT = mockT,
		previousCart = mockCart;
	mockT = createTestT();
	mockCart = { payload: { meta_data: [] } };
	mockRegisters = [
		{
			...mockDirectory[0],
			last_closure: undefined,
			session: { ...mockDirectory[0].session!, status: 'counting' },
		},
		mockDirectory[1],
	];
	mockDrawer = { ...mockDrawer, countingBy: { id: 7, name: 'Alex', at: '2026-10-29T17:41:00Z' } };
	try {
		const view = render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-register-switch'));
		expect(screen.getByTestId('user-sheet-register-A').textContent).toContain('Alex');
		mockDrawer = { ...mockDrawer, countingBy: null };
		view.rerender(<UserSheet open onOpenChange={jest.fn()} />);
		expect(screen.getByTestId('user-sheet-register-A').textContent).not.toContain('Alex');
	} finally {
		mockDrawer = previous;
		mockRegisters = previousRegisters;
		mockT = previousT;
		mockCart = previousCart;
	}
});

// Removing carry-before-switch, failure return or the shared busy hold moves the wrong drawer.
describe('carrying the drawer before a store switch', () => {
	const onOpenChange = jest.fn();
	beforeEach(() => {
		mockStores = ['store-a', 'store-b'];
		mockTargetKnown = true;
		mockDrawer.session = {
			id: 'source',
			status: 'open',
			opened_at_gmt: '2026-10-28T09:02:00Z',
			opened_by: 7,
		};
		mockDrawer.binding.status = 'bound';
		mockDrawer.figuresPending = false;
		mockT = createTestT();
		mockCarry.mockReset().mockResolvedValue({ closureId: 'c', sessionId: 'target' });
		mockSwitch.mockReset().mockResolvedValue(true);
		mockLogError.mockClear();
		jest.mocked(Toast.show).mockClear();
		onOpenChange.mockClear();
	});
	afterEach(() => {
		mockTargetKnown = false;
		mockStores = ['store-a'];
	});
	const confirm = async () => {
		fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
		await act(async () => fireEvent.click(screen.getByTestId('user-sheet-store-store-b')));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
	};
	it('carries once, holds the rows until the switch resolves, then closes the sheet', async () => {
		let carried!: () => void;
		let switched!: (value: boolean) => void;
		mockCarry.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					carried = resolve;
				})
		);
		mockSwitch.mockImplementationOnce(
			() =>
				new Promise<boolean>((resolve) => {
					switched = resolve;
				})
		);
		render(<UserSheet open onOpenChange={onOpenChange} />);
		await confirm();
		expect(mockCarry).toHaveBeenCalledWith({
			http: mockHttp,
			storeDB: mockStoreDB,
			userDB: mockUserDB,
			siteUuid: 'site',
			sessionId: 'source',
			fromRegisterId: 'A',
			from: { id: mockStoreId, name: 'UK Store' },
			to: { store: { id: 3, name: 'store-b' }, register: { id: 'B', name: 'Market till' } },
		});
		expect(mockSwitch).not.toHaveBeenCalled();
		fireEvent.click(screen.getByTestId('dismiss'));
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.getByTestId('user-sheet-store-store-b').getAttribute('aria-disabled')).toBe(
			'true'
		);
		await act(async () => carried());
		expect(mockSwitch).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByTestId('user-sheet-store-store-b'));
		expect(screen.queryByTestId('switch-confirm')).toBeNull();
		expect(mockCarry).toHaveBeenCalledTimes(1);
		await act(async () => switched(true));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
	it('does not switch on a refused carry; closes the confirm and re-enables rows', async () => {
		mockCarry.mockRejectedValueOnce(new Error('wcpos_session_already_open'));
		render(<UserSheet open onOpenChange={onOpenChange} />);
		await confirm();
		expect(mockSwitch).not.toHaveBeenCalled();
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.queryByTestId('switch-confirm')).toBeNull();
		expect(screen.queryByTestId('user-sheet-store-band')).toBeNull();
		expect(screen.getByTestId('user-sheet-store-switch').getAttribute('aria-disabled')).not.toBe(
			'true'
		);
		expect(Toast.show).toHaveBeenCalledWith({
			type: 'error',
			text1: 'The drawer carry did not complete. Check both registers before trying again.',
		});
		expect(mockLogError).toHaveBeenCalledWith(
			'Drawer carry failed',
			expect.objectContaining({ code: expect.stringMatching(/^REGISTER/) })
		);
	});
	it('a carry the server committed but this device could not record still switches, with a warning', async () => {
		mockCarry.mockRejectedValueOnce(
			new CarryAdoptionError({ closureId: 'c', sessionId: 't' }, new Error('write'))
		);
		render(<UserSheet open onOpenChange={onOpenChange} />);
		await confirm();
		await waitFor(() => expect(mockSwitch).toHaveBeenCalled());
		expect(Toast.show).toHaveBeenCalledWith({
			type: 'warning',
			text1: 'The drawer was carried. This device records it at the next sync.',
		});
	});
	it('leaving the drawer switches without a carry', async () => {
		render(<UserSheet open onOpenChange={onOpenChange} />);
		fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
		fireEvent.click(screen.getByTestId('user-sheet-store-store-b'));
		fireEvent.click(screen.getByTestId('switch-confirm-carry-leave'));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(mockCarry).not.toHaveBeenCalled();
		expect(mockSwitch).toHaveBeenCalledTimes(1);
	});
	it('keeps a successful carry when switching fails, without carrying again on the next confirm', async () => {
		mockCarry.mockImplementationOnce(async () => {
			mockDrawer.session = null;
		});
		mockSwitch.mockRejectedValueOnce(new Error('hydration failed'));
		render(<UserSheet open onOpenChange={onOpenChange} />);
		await confirm();
		expect(mockCarry).toHaveBeenCalledTimes(1);
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.getByTestId('user-sheet')).toBeTruthy();
		await confirm();
		expect(mockCarry).toHaveBeenCalledTimes(1);
		expect(mockSwitch).toHaveBeenCalledTimes(2);
	});
});

// Cashier PINs (roadmap#635). With PINs off every case above runs as before; these turn them on.
let mockPinSettings = { cashierPins: false, lockAfter: 'never' };
let mockPinStatus = 'unknown';
let mockAuthAnswer: unknown = null;
const mockVerifyOnline = jest.fn();
const mockVerifyOffline = jest.fn(async (..._args: unknown[]) => 'unavailable');
const mockStorePinVerifier = jest.fn(async (..._args: unknown[]) => undefined);
const mockReadSessionPointer = jest.fn();
const mockHandleLoginSuccess = jest.fn(async (_input: unknown) => undefined);
jest.mock('../../../../services/till-lock/pin-settings', () => ({
	...jest.requireActual('../../../../services/till-lock/pin-settings'),
	usePinSettings: () => mockPinSettings,
}));
jest.mock('../../../../services/till-lock/verify-pin-offline', () => ({
	storePinVerifier: (...args: unknown[]) => mockStorePinVerifier(...args),
	verifyPinOffline: (...args: unknown[]) => mockVerifyOffline(...args),
	pinStatusOnDevice: () => mockPinStatus,
}));
jest.mock('../../../../services/till-lock/verify-pin-online', () => ({
	verifyPinOnline: (...args: unknown[]) => mockVerifyOnline(...args),
}));
jest.mock('../../../auth/hooks/use-login-handler', () => ({
	useLoginHandler: () => ({ handleLoginSuccess: mockHandleLoginSuccess, isProcessing: false }),
}));
// The WordPress sign-in answers through the hook's response, as the real redirect does.
jest.mock('../../../../hooks/use-wcpos-auth', () => ({
	useWcposAuth: () => {
		const [response, setResponse] = jest.requireActual('react').useState(null);
		return { isReady: true, response, promptAsync: async () => setResponse(mockAuthAnswer) };
	},
}));

describe('cashier PINs (roadmap#635)', () => {
	const [current, other] = mockCredentials as Record<string, unknown>[];
	const en = createTestT();
	const toOther = { siteID: 'site', wpCredentialsID: 'other', storeID: 'other-store' };
	// The file's Text mock drops testID, so a pane error is found by its words.
	const error = (text: string) => expect(screen.getByText(text)).toBeTruthy();
	let storeId = mockStoreId;
	const row = (uuid: string) => screen.getByTestId(`user-sheet-user-${uuid}`);
	const field = () => screen.getByTestId('pin-pane-field').textContent;
	const enter = (digits: string) => {
		for (const digit of digits) fireEvent.click(screen.getByTestId(`pin-pane-keypad-key-${digit}`));
	};
	const submit = () => act(async () => fireEvent.click(screen.getByTestId('pin-pane-submit')));
	const lockedSheet = (onOpenChange = jest.fn()) => {
		lockTill('current');
		render(<UserSheet open onOpenChange={onOpenChange} />);
	};
	let restore = () => {};
	beforeEach(() => {
		mockT = en;
		mockPinSettings = { cashierPins: true, lockAfter: 'never' };
		mockPinStatus = 'unknown';
		// The sales-today cases above leave the session store at 0; the hand-over needs store 2.
		storeId = mockStoreId;
		mockStoreId = 2;
		Object.assign(current, { id: 7 });
		Object.assign(other, { id: 9 });
		mockVerifyOnline.mockReset().mockResolvedValue({ kind: 'ok', verifier: null });
		mockVerifyOffline.mockClear();
		mockStorePinVerifier.mockClear();
		mockReadSessionPointer.mockReset().mockResolvedValue({ wpCredentialsID: 'other' });
		mockHandleLoginSuccess.mockClear();
		[mockLogin, mockLogout, mockSwitch, mockReplace, mockPush].forEach((fn) => fn.mockClear());
	});
	afterEach(() => {
		restore();
		restore = () => {};
		mockStores = ['store-a'];
		act(() => resetTillLockForTests());
		mockT = (key) => key;
		mockPinSettings = { cashierPins: false, lockAfter: 'never' };
		mockOnline = true;
		mockStoreId = storeId;
		delete current.id;
		delete other.id;
		delete other.capabilities;
	});

	// The render that takes the lock must show nothing that acts, whatever reset follows it.
	// Records the store rows or a confirm rendered while locked, and the confirm's props.
	const watchLocked = () => {
		const seen: string[] = [];
		const latest: { confirm?: React.ComponentProps<typeof switchConfirm.SwitchConfirm> } = {};
		const hooks = jest.requireMock('observable-hooks');
		const suspense = hooks.useObservableSuspense;
		hooks.useObservableSuspense = (resource: unknown) => {
			if (resource === 'stores' && getTillLock().locked) seen.push('store rows');
			return suspense(resource);
		};
		const real = switchConfirm.SwitchConfirm;
		const spy = jest.spyOn(switchConfirm, 'SwitchConfirm').mockImplementation((props) => {
			latest.confirm = props;
			if (props.request && getTillLock().locked) seen.push('confirm');
			return real(props);
		});
		restore = () => {
			hooks.useObservableSuspense = suspense;
			spy.mockRestore();
		};
		return { seen, latest };
	};

	it('a lock while the Store pane is open drops it: the locked sheet, no store row, nothing switches', () => {
		mockStores = ['store-a', 'store-b'];
		const { seen } = watchLocked();
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
		expect(screen.getByTestId('user-sheet-store-store-b')).toBeTruthy();
		act(() => lockTill('current'));
		expect(seen).toEqual([]);
		expect(screen.queryByTestId('user-sheet-store-store-b')).toBeNull();
		expect(screen.queryByTestId('user-sheet-pane-back')).toBeNull();
		expect(screen.getByText('Till locked')).toBeTruthy();
		for (const fn of [mockSwitch, mockBind, mockLogin]) expect(fn).not.toHaveBeenCalled();
	});

	it('a lock with a confirm open closes it, and a confirm reached while locked does nothing', async () => {
		// PINs off: unlocked, a cashier confirm would sign straight in.
		mockPinSettings = { cashierPins: false, lockAfter: 'never' };
		mockDrawer.actions.startCounting.mockClear();
		mockStores = ['store-a', 'store-b'];
		const { seen, latest } = watchLocked();
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(screen.getByTestId('user-sheet-store-switch'));
		fireEvent.click(screen.getByTestId('user-sheet-store-store-b'));
		expect(screen.getByTestId('switch-confirm')).toBeTruthy();
		act(() => lockTill('current'));
		expect(seen).toEqual([]);
		expect(screen.queryByTestId('switch-confirm')).toBeNull();
		expect(screen.getByText('Till locked')).toBeTruthy();
		// The locked render's own handlers, as a confirm opened in that render would call them.
		const { onConfirm, onSignOutAnyway } = latest.confirm!;
		const register = { id: 'back', name: 'Back office' } as never;
		await act(async () => {
			onConfirm({ kind: 'sign-out' });
			onConfirm({ kind: 'register', register, state: '', open: false });
			onConfirm({ kind: 'store', store: { localID: 'store-b', id: 3 } as never });
			onConfirm({ kind: 'cashier', credential: other as never });
			onSignOutAnyway();
		});
		for (const fn of [mockLogout, mockBind, mockSwitch, mockLogin])
			expect(fn).not.toHaveBeenCalled();
		expect(mockDrawer.actions.startCounting).not.toHaveBeenCalled();
		expect(getTillLock().locked).toBe(true);
	});

	it('a lock taken with the sheet open still lets a locked row open the PIN pane', () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		act(() => lockTill('current'));
		fireEvent.click(row('other'));
		expect(field()).toBe('Enter PIN');
		expect(screen.getByTestId('pin-pane-submit').textContent).toContain(
			'Take over as Other cashier'
		);
	});

	it('PINs off: a cashier row hands over exactly as today, with no PIN pane', async () => {
		mockPinSettings = { cashierPins: false, lockAfter: 'never' };
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(row('other'));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(screen.queryByTestId('pin-pane-field')).toBeNull();
		expect(mockLogin).toHaveBeenCalledWith(toOther);
		expect(mockVerifyOnline).not.toHaveBeenCalled();
		expect(mockReadSessionPointer).not.toHaveBeenCalled();
	});

	it('locked: the sheet cannot be closed (onOpenChange(false) is ignored) and hides store, register and sign out', () => {
		const onOpenChange = jest.fn();
		lockedSheet(onOpenChange);
		fireEvent.click(screen.getByTestId('dismiss'));
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.getByText('Till locked')).toBeTruthy();
		expect(screen.getByTestId('user-sheet-description').textContent).toContain(
			"Cashier's sale is kept"
		);
		for (const id of [
			'user-sheet-store-switch',
			'user-sheet-register-switch',
			'user-sheet-sign-out',
			'user-sheet-foot',
		])
			expect(screen.queryByTestId(id)).toBeNull();
	});

	it('locked: lists the locking cashier first with "On the till"', () => {
		lockedSheet();
		const rows = Array.from(
			screen.getByTestId('user-sheet-switch-user').querySelectorAll('[data-testid]')
		)
			.map((element) => element.getAttribute('data-testid'))
			.filter((id) => /^user-sheet-user-[a-z]+$/.test(id ?? ''));
		expect(rows).toEqual(['user-sheet-user-current', 'user-sheet-user-other']);
		expect(row('current').textContent).toContain('On the till');
		expect(row('other').textContent).not.toContain('On the till');
	});

	it("locked: the locking cashier's correct PIN unlocks without login() and leaves the current order id unchanged", async () => {
		const onOpenChange = jest.fn();
		const cart = mockCart;
		lockedSheet(onOpenChange);
		fireEvent.click(row('current'));
		expect(screen.getByTestId('pin-pane-submit').textContent).toContain('Unlock');
		enter('1234');
		await submit();
		expect(mockVerifyOnline).toHaveBeenCalledWith(mockHttp, 7, '1234');
		expect(getTillLock().locked).toBe(false);
		expect(onOpenChange).toHaveBeenCalledWith(false);
		// The session, the store and the order stay exactly as they were.
		for (const fn of [mockLogin, mockLogout, mockSwitch, mockReplace, mockPush])
			expect(fn).not.toHaveBeenCalled();
		expect(mockCart).toBe(cart);
	});

	it('an online PIN ok stores the verifier with lift', async () => {
		const verifier = { alg: 'pbkdf2-sha256', iterations: 1000, salt: 'c2FsdA', hash: 'aGFzaA' };
		mockVerifyOnline.mockResolvedValue({ kind: 'ok', verifier });
		lockedSheet();
		fireEvent.click(row('current'));
		enter('1234');
		await submit();
		expect(mockStorePinVerifier).toHaveBeenCalledWith(7, verifier, { lift: true });
	});

	it("locked: another cashier's correct PIN unlocks and calls login() with that credential", async () => {
		lockedSheet();
		fireEvent.click(row('other'));
		expect(screen.getByTestId('pin-pane-submit').textContent).toContain(
			'Take over as Other cashier'
		);
		enter('1234');
		await submit();
		await waitFor(() => expect(getTillLock().locked).toBe(false));
		expect(mockLogin).toHaveBeenCalledWith(toOther);
		expect(mockReadSessionPointer).toHaveBeenCalledWith(mockUserDB);
	});

	it('locked: a take-over whose login fails stays locked with the first cashier active', async () => {
		lockedSheet();
		mockLogin.mockImplementationOnce(async () => {
			throw new Error('the store refused');
		});
		fireEvent.click(row('other'));
		enter('1234');
		await submit();
		await waitFor(() => expect(screen.getByText('Till locked')).toBeTruthy());
		expect(mockLogin).toHaveBeenCalledTimes(1);
		expect(getTillLock()).toMatchObject({ locked: true, by: 'current' });
		expect(mockReadSessionPointer).not.toHaveBeenCalled();
		// login() returned without committing (an incomplete session): the pointer still names the first.
		mockReadSessionPointer.mockResolvedValueOnce({ wpCredentialsID: 'current' });
		fireEvent.click(row('other'));
		enter('1234');
		await submit();
		await waitFor(() => expect(mockReadSessionPointer).toHaveBeenCalledTimes(1));
		expect(mockLogin).toHaveBeenCalledTimes(2);
		expect(getTillLock()).toMatchObject({ locked: true, by: 'current' });
		expect(screen.getByText('Till locked')).toBeTruthy();
	});

	it('unlocked with PINs on: confirm in SwitchConfirm leads to the PIN pane, and login() is not called before the PIN', async () => {
		render(<UserSheet open onOpenChange={jest.fn()} />);
		fireEvent.click(row('other'));
		await act(async () => fireEvent.click(screen.getByTestId('switch-confirm-confirm')));
		expect(field()).toBe('Enter PIN');
		expect(mockLogin).not.toHaveBeenCalled();
		enter('1234');
		await submit();
		await waitFor(() => expect(mockLogin).toHaveBeenCalledWith(toOther));
	});

	it('a cashier holding every capability is still asked for the PIN', () => {
		other.capabilities = [
			'manage_woocommerce',
			'manage_woocommerce_pos',
			'manage_woocommerce_pos_cash',
			'manage_woocommerce_pos_closures',
			'view_woocommerce_pos_reports',
			'view_woocommerce_pos_costs',
			'reassign_woocommerce_pos_sales',
			'edit_products',
			'edit_others_products',
			'edit_published_products',
			'publish_products',
		];
		lockedSheet();
		fireEvent.click(row('other'));
		expect(field()).toBe('Enter PIN');
		expect(mockLogin).not.toHaveBeenCalled();
		expect(getTillLock().locked).toBe(true);
	});

	it('wrong PIN shows "Wrong PIN. Try again." and clears the digits', async () => {
		mockVerifyOnline.mockResolvedValue({ kind: 'wrong' });
		lockedSheet();
		fireEvent.click(row('other'));
		enter('1234');
		expect(field()).toBe('••••');
		await submit();
		error('Wrong PIN. Try again.');
		expect(field()).toBe('Enter PIN');
		expect(getTillLock().locked).toBe(true);
		expect(mockLogin).not.toHaveBeenCalled();
	});

	it('lockout shows "Too many tries. Try again in 15 min." and disables the pad', async () => {
		mockVerifyOnline.mockResolvedValue({ kind: 'locked', minutes: 15 });
		lockedSheet();
		fireEvent.click(row('other'));
		enter('1234');
		await submit();
		error('Too many tries. Try again in 15 min.');
		expect(screen.getByTestId('pin-pane-keypad-key-1').getAttribute('aria-disabled')).toBe('true');
		enter('5678');
		expect(field()).toBe('Enter PIN');
		expect(screen.getByTestId('pin-pane-submit').getAttribute('aria-disabled')).toBe('true');
	});

	it('no-pin from the store moves to the password pane; success for the same uuid switches, another uuid stays locked', async () => {
		mockVerifyOnline.mockResolvedValue({ kind: 'no-pin' });
		lockedSheet();
		fireEvent.click(row('other'));
		enter('1234');
		await submit();
		expect(
			screen.getByText('No PIN is set for Other cashier, so the store checks the password.')
		).toBeTruthy();
		// Another account signs in: it is saved, as "Another account…" saves it; the till stays locked.
		mockAuthAnswer = { type: 'success', params: { uuid: 'someone-else' } };
		await act(async () => fireEvent.click(screen.getByTestId('password-pane-submit')));
		expect(mockHandleLoginSuccess).toHaveBeenCalledWith({ params: { uuid: 'someone-else' } });
		expect(mockLogin).not.toHaveBeenCalled();
		expect(getTillLock().locked).toBe(true);
		mockAuthAnswer = { type: 'success', params: { uuid: 'other' } };
		await act(async () => fireEvent.click(screen.getByTestId('password-pane-submit')));
		await waitFor(() => expect(getTillLock().locked).toBe(false));
		expect(mockLogin).toHaveBeenCalledWith(toOther);
	});

	it('offline with pinStatusOnDevice "not-set" disables the row with "Needs a connection. No PIN set."', () => {
		mockOnline = false;
		mockPinStatus = 'not-set';
		lockedSheet();
		expect(row('other').getAttribute('aria-disabled')).toBe('true');
		expect(row('other').textContent).toContain('Needs a connection. No PIN set.');
		fireEvent.click(row('other'));
		expect(screen.queryByTestId('pin-pane-field')).toBeNull();
	});

	it("offline submit calls verifyPinOffline and, on 'unavailable', shows the check-connection line", async () => {
		mockOnline = false;
		lockedSheet();
		fireEvent.click(row('other'));
		enter('1234');
		await submit();
		expect(mockVerifyOnline).not.toHaveBeenCalled();
		expect(mockVerifyOffline).toHaveBeenCalledWith(9, '1234');
		error(en('register.check_connection_then_try_again'));
		expect(getTillLock().locked).toBe(true);
	});

	it('submit is disabled until 4 digits and the field takes no seventh digit', () => {
		lockedSheet();
		fireEvent.click(row('other'));
		const button = () => screen.getByTestId('pin-pane-submit');
		enter('123');
		expect(button().getAttribute('aria-disabled')).toBe('true');
		enter('4');
		expect(button().getAttribute('aria-disabled')).not.toBe('true');
		enter('567');
		expect(field()).toBe('••••••');
	});
});
