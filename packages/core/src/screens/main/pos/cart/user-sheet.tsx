import * as React from 'react';
import { View } from 'react-native';

import { format as formatDate } from 'date-fns/format';
import { decode } from 'html-entities';
import { useObservableState, useObservableSuspense } from 'observable-hooks';
import { defer, filter, firstValueFrom, of, repeat, startWith, switchMap, timer } from 'rxjs';

import {
	CarryAdoptionError,
	carryDrawer,
	observeRegister$,
	readLiveSession,
} from '@wcpos/query/register-session';
import {
	observeCredentialStores,
	PENDING_USER_DB_READ,
	readSessionPointer,
	recordCashierProfile,
} from '@wcpos/query/user-db';
import { AmountFigure } from '@wcpos/components/amount-figure';
import { Avatar, getInitials } from '@wcpos/components/avatar';
import { PressableSurface } from '@wcpos/components/pressable-surface';
import { Icon } from '@wcpos/components/icon';
import { IconButton } from '@wcpos/components/icon-button';
import { PropertyList, PropertyRow, PropertyVerb } from '@wcpos/components/property-row';
import { ToneDisc } from '@wcpos/components/tone-disc';
import { permissionRegistrySupported } from '@wcpos/utils/permission-registry';
import { Platform } from '@wcpos/utils/platform';
import { openExternalURL } from '@wcpos/utils/open-external-url';
import { Loader } from '@wcpos/components/loader';
import { Portal } from '@wcpos/components/portal';
import type { ReadonlyWpCredentialsRecord } from '@wcpos/query/user-db';
import { Notice } from '@wcpos/components/notice';
import { MenuRow } from '@wcpos/components/menu-row';
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@wcpos/components/dialog';
import { Suspense } from '@wcpos/components/suspense';
import { Text } from '@wcpos/components/text';
import { Toast } from '@wcpos/components/toast';
import { useHttpClient } from '@wcpos/hooks/use-http-client';
import { requestStateManager } from '@wcpos/hooks/use-http-client/request-state-manager';
import {
	observeCashierSalesTotal,
	observeOpenCartCount,
	useDocField,
	useQueryRuntime,
} from '@wcpos/query';
import { log } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';

import { FigureTile } from './figure-tile';
import { ageLabel } from './register-bar.helpers';
import { Ticking } from './ticking';
import { SwitchConfirm, type SwitchRequest } from './switch-confirm';
import { usePaymentInFlight } from '../checkout/payments/payment-in-flight';
import { useRegisterSession } from '../../../../services/register-session/use-register-session';
import { credentialsListResource } from '../../../../hooks/user-db-list-resources';
import { useAppState, useStoreSession } from '../../../../contexts/app-state';
import { cashierRequest, recoverCashierBody } from '../../../../hooks/use-user-validation';
import { storeRequestFailureCode } from '../../../../utils/store-request-failure-code';
import { useT } from '../../../../contexts/translations';
import {
	convertLocalDateToUTCString,
	convertUTCStringToLocalDate,
} from '../../../../hooks/use-local-date';
import { useStoreDay, zoneOptions } from '../../../../hooks/use-store-day';
import { useRegisterBinding } from '../../../../services/register/use-register-binding';
import { AddUserButton } from '../../../auth/components/add-user-button';
import { useCurrencyFormat } from '../../hooks/use-currency-format';
import { RecordAvatar, UserAvatar } from '../../components/user-avatar';
import { useSwitchStore } from './use-switch-store';
import { useRestHttpClient } from '../../hooks/use-rest-http-client';
import { storeListResource } from '../../hooks/store-list-resource';
import { useCurrentOrderOptional } from '../contexts/current-order/context';
import { isCartAttributed } from '../../../../services/register-session/cart-attribution';
import { useAwaitingStoreCount } from '../checkout/use-awaiting-store';
import { PasswordPane, PinPane } from './pin-pane';
import {
	pinStatusOnDevice,
	unlockTill,
	usePinSettings,
	useTillLock,
} from '../../../../services/till-lock';

export function useSalesToday() {
	const { wpCredentials, store } = useStoreSession();
	const runtime = useQueryRuntime();
	const storeDay = useStoreDay();
	const sales$ = React.useMemo(() => {
		// Re-arm at each store midnight (including DST); unsubscribing cancels the timer.
		const midnight$ = defer(() => {
			const { to } = storeDay.dayBounds(storeDay.today());
			return timer(new Date(to.getTime() + 1));
		}).pipe(repeat(), startWith(0));
		return midnight$.pipe(
			switchMap(() => {
				const { from, to } = storeDay.dayBounds(storeDay.today());
				// dayBounds ends inclusively; the read uses an exclusive upper bound.
				const end = new Date(to.getTime() + 1);
				// Local read only: opening the user sheet must not declare a new server fetch.
				return observeCashierSalesTotal(runtime.engine, {
					cashierId: String(wpCredentials.id),
					storeId: store.id ? String(store.id) : 'woocommerce-pos',
					fromGmt: convertLocalDateToUTCString(from),
					toGmt: convertLocalDateToUTCString(end),
				});
			})
		);
	}, [runtime.engine, runtime.locale, wpCredentials.id, store.id, storeDay]);
	return useObservableState(sales$, { total: 0, count: 0 });
}

export function SalesTile({ sub }: { sub?: string }) {
	const { total } = useSalesToday();
	const { format } = useCurrencyFormat();
	const t = useT();
	return (
		<FigureTile
			testID="user-sheet-sales-today"
			label={t('register.your_sales_today')}
			value={format(total)}
			sub={sub}
		/>
	);
}

function useDrawerFigure(registerName?: string | null) {
	const { format } = useCurrencyFormat();
	const { session, expected, lastClosure, blind, salesCount, binding, figuresPending } =
		useRegisterSession();
	const { site } = useStoreSession();
	const credentials = useObservableSuspense(credentialsListResource(site));
	const opener = credentials.find((row) => row.id === session?.opened_by);
	const { timezone } = useStoreDay();
	const t = useT();
	const amount = figuresPending
		? '—'
		: blind
			? t('register.sales_count', { count: salesCount })
			: format(Number(expected.cash ?? 0));
	const closedLine = t('register.register_closed_last_closure', {
		// Prefer the store's acknowledged number over the provisional offline number.
		n: lastClosure?.server_number ?? lastClosure?.number ?? '—',
	});
	const openerLine =
		session &&
		(figuresPending ? (
			<Text variant="key">{t('register.figures_after_sync')}</Text>
		) : (
			<View className="flex-row items-center gap-1">
				<Text variant="key">
					{registerName ? `${registerName} · ` : ''}
					{t('register.opened_at_by', {
						time: formatDate(
							convertUTCStringToLocalDate(session.opened_at_gmt),
							'HH:mm',
							zoneOptions(timezone)
						),
					})}
				</Text>
				<Avatar
					size="sm"
					source={opener?.avatar_url ? { uri: opener.avatar_url } : undefined}
					fallback={getInitials(opener?.display_name ?? t('register.unknown_cashier'))}
				/>
			</View>
		));
	return {
		visible: binding.status === 'bound' && !!(session || lastClosure),
		figure: session ? <AmountFigure size="tile">{amount}</AmountFigure> : <Text>{closedLine}</Text>,
		openerLine,
	};
}

export function DrawerTile({ label }: { label: string }) {
	const { visible, figure, openerLine } = useDrawerFigure();
	if (!visible) return null;
	return (
		<View testID="user-sheet-drawer" className="border-border flex-1 rounded-lg border px-3 py-2.5">
			<Text variant="key">{label}</Text>
			{figure}
			{openerLine}
		</View>
	);
}

/**
 * The sheet shows a count in progress and holds its cashier rows for this till's count (the count
 * mark, row 9) and for a close the store refused back at counting (row 10): the cart treats that as
 * this till's count too (Paul, 2026-12-08). The count mark stays the read for row 9: the derived
 * state differs from it mid-abandon (#4054).
 */
const countInProgress = ({ countingHere, state }: ReturnType<typeof useRegisterSession>) =>
	countingHere || (state.kind === 'own-count' && state.status === 'counting' && state.refused);

function DrawerDoor({ onOpen, busy }: { onOpen: () => void; busy: boolean }) {
	const { registers, registerName } = useRegisterBinding();
	const { visible, figure, openerLine } = useDrawerFigure(
		registers.length > 1 ? registerName : undefined
	);
	const registerSession = useRegisterSession();
	const { session, countingBy } = registerSession;
	const { timezone } = useStoreDay();
	const t = useT();
	if (!visible) return null;
	const verbs = countInProgress(registerSession)
		? t('register.drawer_counting_back', {
				time: countingBy?.at
					? formatDate(convertUTCStringToLocalDate(countingBy.at), 'HH:mm', zoneOptions(timezone))
					: '—',
			})
		: session
			? t('register.drawer_verbs')
			: t('register.drawer_closed_verbs');
	return (
		<PressableSurface
			testID="user-sheet-drawer"
			onPress={onOpen}
			disabled={busy}
			wash="accent"
			className="border-border rounded-lg border"
		>
			<View className="flex-row items-center gap-3 px-3 py-2.5">
				<ToneDisc tone="muted" icon="register" size="sm" />
				<View className="min-w-0 flex-1">
					<Text variant="key">{t('register.in_the_drawer_tile')}</Text>
					{openerLine}
				</View>
				{figure}
			</View>
			<View
				testID="user-sheet-drawer-verbs"
				className="border-border flex-row items-center justify-between border-t px-3 py-2"
			>
				<Text variant="link">{verbs}</Text>
				<Icon name="chevronRight" className="text-primary" />
			</View>
		</PressableSurface>
	);
}

/**
 * ADR 0040 Decided 1 rule 1: the cashier is never unaware of a sale the store has not heard.
 * The money journal is per cashier (the store database is keyed by credential), so per Paul's
 * 2026-10-23 ruling a deferred sale is sent only by its own cashier's session, never under
 * another. This sheet is where a switch or sign-out happens, so it tells the cashier who holds it.
 */
function AwaitingStore() {
	const count = useAwaitingStoreCount();
	const t = useT();
	if (count === 0) return null;
	return (
		<Notice
			tone="warning"
			testID="user-sheet-awaiting-store"
			title={`${t('register.awaiting_store_label')} · ${t('register.sales_count', { count })}`}
			description={t('register.awaiting_store_sent_when_signed_in')}
		/>
	);
}

// Local read only: the open-orders handle would declare a server fetch per cashier (line 51).
function CashierRow({
	credential,
	registerId,
	disabled,
	onTill,
	needsConnection,
	onChoose,
}: {
	credential: ReadonlyWpCredentialsRecord;
	registerId?: string | null;
	disabled: boolean;
	/** The cashier who locked the till. */
	onTill?: boolean;
	/** PINs on, offline, and this device holds no PIN for the cashier. */
	needsConnection?: boolean;
	onChoose: (request: SwitchRequest) => void;
}) {
	const runtime = useQueryRuntime();
	const { store } = useStoreSession();
	const t = useT();
	const count$ = React.useMemo(
		() =>
			credential.id === undefined
				? of(0)
				: observeOpenCartCount(runtime.engine, {
						cashierId: credential.id,
						storeId: store.id,
						registerId,
					}),
		[runtime.engine, credential.id, store.id, registerId]
	);
	const count = useObservableState(count$, 0);
	return (
		<MenuRow
			testID={`user-sheet-user-${credential.uuid}`}
			disabled={disabled || needsConnection}
			onPress={() => onChoose({ kind: 'cashier', credential })}
			leading={
				<RecordAvatar
					record={credential}
					avatarUrl={credential.avatar_url}
					name={credential.display_name}
					size="md"
				/>
			}
			label={credential.display_name}
			description={
				needsConnection
					? t('register.pin_needs_connection')
					: [
							onTill && t('register.on_the_till'),
							count > 0 && t('register.open_carts_count', { count }),
						]
							.filter(Boolean)
							.join(' · ') || undefined
			}
		/>
	);
}

function UserRows({
	busy,
	hold,
	counting,
	registerId,
	lockedBy,
	needsConnection,
	onChoose,
}: {
	busy: boolean;
	hold: boolean;
	counting: boolean;
	registerId?: string | null;
	/** While locked, every cashier is listed, the one who locked first. */
	lockedBy: string | null;
	needsConnection: (credential: ReadonlyWpCredentialsRecord) => boolean;
	onChoose: (request: SwitchRequest) => void;
}) {
	const { site, wpCredentials } = useStoreSession();
	const credentials = useObservableSuspense(credentialsListResource(site));
	const rows = lockedBy
		? [
				...credentials.filter((credential) => credential.uuid === lockedBy),
				...credentials.filter((credential) => credential.uuid !== lockedBy),
			]
		: credentials.filter((credential) => credential.uuid !== wpCredentials.uuid);

	return (
		<>
			{rows.map((credential) => (
				<CashierRow
					key={credential.uuid}
					credential={credential}
					registerId={registerId}
					// The cashier who locked can always unlock; a hold or a count blocks only a take-over.
					disabled={busy || (credential.uuid !== lockedBy && (hold || counting))}
					onTill={credential.uuid === lockedBy}
					needsConnection={needsConnection(credential)}
					onChoose={onChoose}
				/>
			))}
		</>
	);
}

function StoreRows({
	busy,
	hold,
	online,
	onChoose,
}: {
	busy: boolean;
	hold: boolean;
	online: boolean;
	onChoose: (request: SwitchRequest) => void;
}) {
	const { wpCredentials, store } = useStoreSession();
	const stores = useObservableSuspense(storeListResource(wpCredentials));
	if (stores.length <= 1) return null;
	return (
		<View testID="user-sheet-store-band">
			{stores.map((row) => (
				<MenuRow
					key={row.localID}
					testID={`user-sheet-store-${row.localID}`}
					choice
					selected={row.localID === store.localID}
					disabled={row.localID === store.localID || busy || hold || !online}
					onPress={
						row.localID === store.localID || busy || hold || !online
							? undefined
							: () => onChoose({ kind: 'store', store: row })
					}
					label={row.name}
				/>
			))}
		</View>
	);
}

function RegisterRows({
	attributed,
	busy,
	hold,
	onChoose,
}: {
	attributed: boolean;
	busy: boolean;
	hold: boolean;
	onChoose: (request: SwitchRequest) => void;
}) {
	const { userDB, site } = useStoreSession();
	const { registers, registerId, refresh } = useRegisterBinding();
	// The directory keeps its loaded answer until asked again; the band asks on every opening,
	// as the picker did, so another till's open, close or count reaches the rows (Codex, #3045).
	React.useEffect(() => {
		void refresh();
	}, [refresh]);
	const register$ = React.useMemo(() => observeRegister$(userDB), [userDB]);
	const device = useObservableState(register$);
	const { countingBy } = useRegisterSession();
	const { timezone } = useStoreDay();
	const t = useT();
	return (
		<View testID="user-sheet-register-band">
			{registers.map((row) => {
				const cached = device?.sites[site.uuid!]?.registers?.[row.id];
				const live = cached ? cached.live : (readLiveSession(site.uuid!, row.id) ?? row.session);
				const description =
					live?.status === 'counting'
						? row.id === registerId && countingBy
							? t('register.counting_by_since', {
									name: countingBy.name ?? t('register.unknown_cashier'),
									time: countingBy.at
										? formatDate(
												convertUTCStringToLocalDate(countingBy.at),
												'HH:mm',
												zoneOptions(timezone)
											)
										: '—',
								})
							: t('register.counting_short')
						: live?.status === 'open'
							? t('register.open_since_name', {
									time: formatDate(
										convertUTCStringToLocalDate(live.opened_at_gmt),
										'HH:mm',
										zoneOptions(timezone)
									),
									name: live.opened_by?.name ?? t('register.unknown_cashier'),
								})
							: t('register.closed_last_closure_short', {
									number: row.last_closure?.number ?? '—',
								});
				return (
					<MenuRow
						key={row.id}
						testID={`user-sheet-register-${row.id}`}
						choice
						selected={row.id === registerId}
						label={row.name}
						description={description}
						disabled={row.id === registerId || attributed || busy || hold}
						onPress={
							row.id === registerId || attributed || busy || hold
								? undefined
								: () =>
										onChoose({ kind: 'register', register: row, state: description, open: !!live })
						}
					/>
				);
			})}
		</View>
	);
}

/** The Store fact row: the current store, and Switch only when the login has more than one. */
function StoreRow({
	busy,
	paying,
	online,
	storeName,
	onSwitch,
}: {
	busy: boolean;
	paying: boolean;
	online: boolean;
	storeName?: string;
	onSwitch: () => void;
}) {
	const { wpCredentials } = useStoreSession();
	// Suspends until the list answers, inside its own boundary so the sheet never blanks (#3045's rule).
	const stores = useObservableSuspense(storeListResource(wpCredentials));
	const t = useT();
	return (
		<PropertyRow
			id="store"
			label={t('register.store')}
			help={
				stores.length > 1 && !online && !paying ? t('register.needs_store_to_switch') : undefined
			}
			verb={
				stores.length > 1 && (
					<PropertyVerb
						testID="user-sheet-store-switch"
						disabled={busy || paying || !online}
						onPress={onSwitch}
					>
						{t('common.switch')}
					</PropertyVerb>
				)
			}
		>
			<Text>{storeName}</Text>
		</PropertyRow>
	);
}

/**
 * The cashier's sheet: who is signed in, what they sold today, and the ways to change who
 * or where. The drawer figure is the door to its register panel; Settings and Support stay in the drawer.
 */
export function UserSheet({
	open,
	onOpenChange,
	onOpenRegister,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onOpenRegister?: (pane?: 'register' | 'count') => void;
}) {
	const { site, store, storeDB, userDB, wpCredentials, logout } = useStoreSession();
	const http = useRestHttpClient();
	// No token refresh: it reads another login's profile, never the signed-in cashier's.
	const cashierHttp = useHttpClient();
	const { login, user } = useAppState();
	const [request, setRequest] = React.useState<SwitchRequest | null>(null);
	const [pane, setPane] = React.useState<'sheet' | 'store' | 'register' | 'pin' | 'password'>(
		'sheet'
	);
	// The cashier the PIN or password pane is for (roadmap#635).
	const [target, setTarget] = React.useState<ReadonlyWpCredentialsRecord | null>(null);
	const pins = usePinSettings().cashierPins;
	const lock = useTillLock();
	const lockedBy = lock.locked ? lock.by : null;
	const locked = lockedBy !== null;
	// Fail closed: a lock drops whatever the sheet held open (a Store or Register pane, a confirm,
	// a cashier pane) before that render commits, so nothing opened before it acts without a PIN.
	// A PIN pane opened while locked survives: this acts only on the change into locked (#4074).
	const [wasLocked, setWasLocked] = React.useState(locked);
	if (locked !== wasLocked) {
		setWasLocked(locked);
		if (locked) {
			setPane('sheet');
			setRequest(null);
			setTarget(null);
		}
	}
	const { total } = useSalesToday();
	const { format } = useCurrencyFormat();
	const paying = usePaymentInFlight();
	const registerSession = useRegisterSession();
	const { session, loaded, actions, binding, allowed } = registerSession;
	const counting = countInProgress(registerSession);
	const online = useOnlineStatus().status === 'online-website-available';
	const displayName = useDocField(wpCredentials, (value) => value.display_name) as string;
	const { handleSwitchStore, isSwitching } = useSwitchStore();
	// One action at a time: a cashier switch or a register bind in flight holds the store band as
	// the store switch holds them, so a later tap never commits a login or a binding against the
	// store the earlier one is replacing (CodeRabbit, #3045).
	const [acting, setActing] = React.useState(false);
	const busy = isSwitching || acting;
	const act = async (work: () => Promise<unknown>) => {
		setActing(true);
		try {
			await work();
		} finally {
			setActing(false);
			setPane('sheet');
		}
	};
	// The cashier sheet comes from the right on every screen, the POS included (Paul, 2026-10-30:
	// one door, one side; this reverses the 10-28 map's products-side rule for the sheet only).
	const side = 'right';
	const { registers, registerName, status, bind } = useRegisterBinding();
	const lastAccess = useDocField(wpCredentials, (value) => value.last_access);
	// `last_access` is this device's till stamp (see `stampTillAccess`); an unreadable one drops the time.
	const signedInAt = lastAccess ? new Date(lastAccess) : null;
	const signedIn = signedInAt && !Number.isNaN(signedInAt.getTime()) ? signedInAt : null;
	const storeName = decode(useDocField(store, (value) => value.name) ?? '');
	const { timezone } = useStoreDay();
	const currentOrder = useCurrentOrderOptional();
	// A page bar is outside CurrentOrderProvider; no shared selection exists yet (ADR 0030).
	const attributed = !currentOrder || isCartAttributed(currentOrder.payload);
	const t = useT();
	const reason = currentOrder
		? t('register.switch_register_blocked_cart')
		: t('register.switch_register_unavailable_here');
	// Resolves true only when login() resolved; every failure is reported here and resolves false.
	const switchUser = async (credential: ReadonlyWpCredentialsRecord): Promise<boolean> => {
		try {
			// Switching is a one-shot read of the first non-pending database answer.
			const storeHere = async () =>
				(
					await firstValueFrom(
						observeCredentialStores(credential).pipe(
							filter((value) => value !== PENDING_USER_DB_READ)
						)
					)
				).find((candidate) => candidate.id === store.id);
			let next = await storeHere();
			if (!next) {
				// A login added from this sheet has no stores until its cashier profile is read, which
				// only the connect screen did. Read it here with its own token; a login the store has not
				// confirmed for this store is refused in place, never by signing the till out.
				if (!online) {
					Toast.show({ text1: t('register.needs_store_to_switch'), type: 'warning' });
					return false;
				}
				const { endpoint, config } = cashierRequest(site, credential.id!, credential.access_token!);
				// The outgoing session's auth hold cannot fix or break this login's own token.
				const { data: raw } = await cashierHttp.get(endpoint, { ...config, unauthenticated: true });
				const data = recoverCashierBody(raw, credential.id!) ?? raw;
				if (
					!data ||
					typeof data !== 'object' ||
					(data.id !== undefined && data.id !== credential.id)
				)
					throw new Error('The cashier profile is not this login');
				await recordCashierProfile(userDB, credential, data, {
					userUuid: user.uuid,
					siteUuid: site.uuid,
					registry: permissionRegistrySupported(site.wcpos_version),
				});
				next = await storeHere();
				if (!next) {
					Toast.show({ text1: t('auth.no_stores_for_this_user'), type: 'warning' });
					return false;
				}
			}
			requestStateManager.clearRefreshedToken();
			requestStateManager.setAuthFailed(false);
			await login({
				siteID: site.uuid!,
				wpCredentialsID: credential.uuid!,
				storeID: next.localID!,
			});
			return true;
		} catch (error) {
			// What the store answered (a 403 is AUTH201), else the unexpected sign-in failure it was.
			const code = storeRequestFailureCode(error);
			log.error('Store login failed', {
				code: code === ERROR_CODES.UNEXPECTED_ERROR ? ERROR_CODES.AUTH_UNEXPECTED : code,
				showToast: true,
				context: { error },
			});
			return false;
		}
	};
	const openRegister = (pane: 'register' | 'count' = 'register') => {
		onOpenRegister?.(pane);
		setPane('sheet');
		onOpenChange(false);
	};
	const askPin = (credential: ReadonlyWpCredentialsRecord) => {
		setTarget(credential);
		setPane('pin');
	};
	// The PIN or password said yes: the cashier who locked just unlocks, anyone else takes over.
	const takeOver = (credential: ReadonlyWpCredentialsRecord) => {
		if (credential.uuid !== lockedBy) {
			// Fail closed: the till unlocks only once login() resolved and the session pointer names
			// the new cashier (an incomplete session returns without committing); else it stays locked.
			return void act(async () => {
				if (!(await switchUser(credential))) return;
				const pointer = await readSessionPointer(userDB);
				if (pointer?.wpCredentialsID === credential.uuid) unlockTill();
			});
		}
		unlockTill();
		setPane('sheet');
		onOpenChange(false);
	};
	const run = (request: SwitchRequest) => {
		if (locked) return;
		switch (request.kind) {
			case 'cashier':
				if (pins) return askPin(request.credential);
				return void act(() => switchUser(request.credential));
			case 'store':
				return void act(async () => {
					if (request.carry) {
						try {
							await carryDrawer({
								http,
								storeDB,
								userDB,
								siteUuid: site.uuid!,
								sessionId: session!.id,
								fromRegisterId: binding.registerId!,
								from: { id: store.id!, name: store.name ?? '' },
								to: request.carry,
							});
						} catch (error) {
							// The server carried: the drawer is in Y and the next cycle records it; switch.
							const carried = error instanceof CarryAdoptionError;
							Toast.show({
								text1: carried ? t('common.carry_recorded_later') : t('common.carry_failed'),
								type: carried ? 'warning' : 'error',
							});
							log.error('Drawer carry failed', {
								code: ERROR_CODES.REGISTER_CARRY_FAILED,
								context: { error, carried },
							});
							if (!carried) return;
						}
					}
					if (await handleSwitchStore(request.store)) onOpenChange(false);
				});
			case 'register':
				return void act(() => bind(request.register.id));
			case 'sign-out':
				// The count first, the panel only once it started: a refusal (figures turned pending,
				// the session gone) keeps the sheet and says so, as the register panel's own button
				// does (CodeRabbit, #3056).
				return void act(async () => {
					try {
						await actions.startCounting();
					} catch (error) {
						log.error('The count could not start', {
							code: ERROR_CODES.REGISTER_CLOSE_REFUSED,
							showToast: true,
							context: { error },
						});
						return;
					}
					openRegister('count');
				});
		}
	};
	const externalGlyph = <Icon name="openExternal" size="sm" className="text-muted-foreground" />;
	const cashierPane = (pane === 'pin' || pane === 'password') && target ? target : null;
	const targetLabel = (credential: ReadonlyWpCredentialsRecord) =>
		credential.uuid === lockedBy
			? t('register.unlock')
			: t('register.take_over_as', { name: credential.display_name });
	const needsConnection = (credential: ReadonlyWpCredentialsRecord) =>
		pins &&
		!online &&
		credential.id !== undefined &&
		pinStatusOnDevice(credential.id) === 'not-set';
	return (
		<>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					// A locked till's sheet stays until a PIN opens it: no close, Escape, overlay or back.
					if (!next && (busy || locked)) return;
					if (!next) setPane('sheet');
					onOpenChange(next);
				}}
			>
				<DialogContent
					side={side}
					size="lg"
					testID="user-sheet"
					closeButtonProps={locked ? { className: 'hidden', disabled: true } : undefined}
				>
					{cashierPane ? (
						<DialogHeader className="flex-row items-center gap-3">
							<IconButton
								name="chevronLeft"
								testID="user-sheet-pane-back"
								accessibilityLabel={t('common.back')}
								onPress={() => setPane('sheet')}
							/>
							<RecordAvatar
								record={cashierPane}
								avatarUrl={cashierPane.avatar_url}
								name={cashierPane.display_name}
								size="md"
							/>
							<View className="min-w-0 flex-1">
								<DialogTitle numberOfLines={1}>{cashierPane.display_name}</DialogTitle>
							</View>
						</DialogHeader>
					) : pane !== 'sheet' ? (
						<DialogHeader className="flex-row items-center gap-3">
							<IconButton
								name="chevronLeft"
								testID="user-sheet-pane-back"
								accessibilityLabel={t('common.back')}
								onPress={() => setPane('sheet')}
							/>
							<View className="min-w-0 flex-1">
								<DialogTitle>
									{pane === 'store' ? t('register.switch_store') : t('register.switch_register')}
								</DialogTitle>
								{/* A hold is said once, here; the rows keep their live state. */}
								{!paying && (pane === 'store' ? !online : attributed) && (
									<DialogDescription testID="user-sheet-pane-reason">
										{pane === 'store' ? t('register.needs_store_to_switch') : reason}
									</DialogDescription>
								)}
							</View>
						</DialogHeader>
					) : locked ? (
						<DialogHeader className="flex-row items-center gap-3">
							<Icon name="lock" className="text-muted-foreground" />
							<View className="min-w-0 flex-1">
								<DialogTitle numberOfLines={1}>{t('register.till_locked')}</DialogTitle>
								<DialogDescription testID="user-sheet-description">
									{/* The lock is always taken by the signed-in cashier, so their name is the header's. */}
									{[
										registers.length > 1 && registerName,
										t('register.locked_sale_kept', { name: displayName }),
									]
										.filter(Boolean)
										.join(' · ')}
								</DialogDescription>
							</View>
						</DialogHeader>
					) : (
						<DialogHeader className="flex-row items-center gap-3">
							<UserAvatar wpCredentials={wpCredentials} displayName={displayName} />
							<View className="min-w-0 flex-1">
								<DialogTitle numberOfLines={1}>{displayName}</DialogTitle>
								<Ticking>
									{(nowMs) => (
										<DialogDescription testID="user-sheet-description">
											{[
												storeName,
												registers.length > 1 && registerName,
												signedIn &&
													t('register.on_the_till_since', {
														time: formatDate(signedIn, 'HH:mm', zoneOptions(timezone)),
													}),
												signedIn && ageLabel(t, signedIn.getTime(), nowMs),
											]
												.filter(Boolean)
												.join(' · ')}
										</DialogDescription>
									)}
								</Ticking>
							</View>
						</DialogHeader>
					)}
					{/* Locked: the rows alone. Sales, the drawer door, Store, Register and Sign out come back on
					    unlock; signing out would skip the PIN and the door leads off the sheet (roadmap#635). */}
					{open && pane === 'sheet' && locked && (
						<DialogBody className="gap-0">
							<View testID="user-sheet-switch-user">
								<View className="h-band border-border mt-2 flex-row items-center border-b px-2.5">
									<Text variant="caption">{t('register.whos_at_till')}</Text>
								</View>
								<Suspense>
									<UserRows
										busy={busy}
										hold={paying}
										counting={counting}
										registerId={binding.registerId}
										lockedBy={lockedBy}
										needsConnection={needsConnection}
										// Locked, a row goes straight to the PIN; unlocked, SwitchConfirm asks first.
										onChoose={(request) => request.kind === 'cashier' && askPin(request.credential)}
									/>
								</Suspense>
								{online && !busy && !paying && (
									<AddUserButton site={site} hasExistingUsers compact />
								)}
							</View>
						</DialogBody>
					)}
					{open && pane === 'sheet' && !locked && (
						<DialogBody className="gap-0">
							<Suspense>
								<View
									testID="user-sheet-sales-today"
									className="flex-row items-center justify-between px-3 py-2.5"
								>
									<Text variant="key">{t('register.your_sales_today')}</Text>
									<AmountFigure size="tile">{format(total)}</AmountFigure>
								</View>
								<DrawerDoor
									busy={busy}
									onOpen={() => openRegister(counting ? 'count' : 'register')}
								/>
							</Suspense>
							<AwaitingStore />
							{paying && (
								<Notice
									tone="info"
									testID="user-sheet-hold"
									title={t('register.finish_payment_first')}
								/>
							)}
							<View testID="user-sheet-switch-user">
								<View className="h-band border-border mt-2 flex-row items-center justify-between border-b px-2.5">
									<Text variant="caption">{t('register.hand_the_till_to')}</Text>
									{counting && !paying && (
										<Text variant="key">{t('register.finish_count_first')}</Text>
									)}
								</View>
								<Suspense>
									<UserRows
										busy={busy}
										hold={paying}
										counting={counting}
										registerId={binding.registerId}
										lockedBy={null}
										needsConnection={needsConnection}
										onChoose={setRequest}
									/>
								</Suspense>
								{/* Every session-changing action is inert while a store switch hydrates: the overlay
								    covers the pointer, not the keyboard, and a sign-out mid-switch would be undone
								    when the switch publishes its session (Codex, #3045). */}
								{online && !busy && !paying && (
									<AddUserButton site={site} hasExistingUsers compact />
								)}
							</View>
							<View className="mt-2">
								<PropertyList prefix="user-sheet">
									<Suspense>
										<StoreRow
											busy={busy}
											paying={paying}
											online={online}
											storeName={storeName}
											onSwitch={() => setPane('store')}
										/>
									</Suspense>
									{status === 'bound' && registers.length > 1 && (
										<PropertyRow
											id="register"
											label={t('register.register')}
											help={attributed && !paying ? reason : undefined}
											verb={
												<PropertyVerb
													testID="user-sheet-register-switch"
													disabled={attributed || busy || paying}
													onPress={() => setPane('register')}
												>
													{t('common.switch')}
												</PropertyVerb>
											}
										>
											<Text>{registerName}</Text>
										</PropertyRow>
									)}
								</PropertyList>
							</View>
						</DialogBody>
					)}
					{open && cashierPane && (
						<DialogBody>
							{pane === 'pin' ? (
								<PinPane
									credential={cashierPane}
									submitLabel={targetLabel(cashierPane)}
									onVerified={() => takeOver(cashierPane)}
									onNoPin={() => setPane('password')}
								/>
							) : (
								<PasswordPane
									site={site}
									credential={cashierPane}
									submitLabel={targetLabel(cashierPane)}
									onSignedIn={() => takeOver(cashierPane)}
								/>
							)}
						</DialogBody>
					)}
					{open && !locked && (pane === 'store' || pane === 'register') && (
						<DialogBody>
							<Suspense>
								{pane === 'store' ? (
									<StoreRows busy={busy} hold={paying} online={online} onChoose={setRequest} />
								) : (
									<RegisterRows
										attributed={attributed}
										busy={busy}
										hold={paying}
										onChoose={setRequest}
									/>
								)}
							</Suspense>
						</DialogBody>
					)}
					{open && pane === 'sheet' && !locked && Platform.isWeb && (
						<View
							testID="user-sheet-foot"
							className="border-border flex-row items-center gap-4 border-t px-4 py-2"
						>
							<PressableSurface
								testID="user-sheet-wp-admin"
								minTarget
								wash="none"
								className="flex-row items-center gap-1"
								onPress={() => openExternalURL(`${site.url}/wp-admin`)}
							>
								{externalGlyph}
								<Text variant="key">{t('common.wordpress_admin')}</Text>
							</PressableSurface>
							<PressableSurface
								testID="user-sheet-desktop-app"
								minTarget
								wash="none"
								className="flex-row items-center gap-1"
								onPress={() => openExternalURL('https://github.com/wcpos/electron/releases')}
							>
								{externalGlyph}
								<Text variant="key">{t('common.desktop_app')}</Text>
							</PressableSurface>
						</View>
					)}
					<DialogFooter
						close={!locked}
						destructive={
							pane !== 'sheet' || locked
								? undefined
								: {
										label: t('register.sign_out'),
										testID: 'user-sheet-sign-out',
										// A bound register whose session has not loaded is not closed; Sign out waits for
										// the answer rather than skipping the question (Codex, #3056).
										disabled: busy || paying || (binding.status === 'bound' && !loaded),
										// `closeFirstOnSignOut` says which sessions to close first (#3056).
										onPress: () =>
											allowed.closeFirstOnSignOut
												? setRequest({ kind: 'sign-out' })
												: void act(() => logout()),
									}
						}
					/>
				</DialogContent>
				<SwitchConfirm
					request={locked ? null : request}
					onOpenChange={(o) => {
						if (!o) setRequest(null);
					}}
					onConfirm={run}
					onSignOutAnyway={() => {
						if (!locked) void act(() => logout());
					}}
				/>
				{isSwitching ? (
					<Portal name="store-switch-overlay">
						<View
							testID="store-switch-overlay"
							className="bg-background/80 absolute inset-0 z-50 items-center justify-center gap-3"
						>
							<Loader size="xl" />
							<Text>{t('common.switching_store')}</Text>
						</View>
					</Portal>
				) : null}
			</Dialog>
		</>
	);
}
