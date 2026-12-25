import * as React from 'react';
import { ScrollView, View } from 'react-native';

import { useLocalSearchParams, useRouter } from 'expo-router';
import { format } from 'date-fns/format';
import { parseISO } from 'date-fns/parseISO';

import { Text } from '@wcpos/components/text';
import type { ClosureRow } from '@wcpos/query/register-session';
import { ErrorBoundary } from '@wcpos/components/error-boundary';
import { Suspense } from '@wcpos/components/suspense';
import { useIsPhone } from '@wcpos/components/lib/device';
import { cn } from '@wcpos/components/lib/utils';
import { noStoreFilter, type SortFieldsByCollection } from '@wcpos/query/query-state';
import { useGround } from '@wcpos/components/lib/ground';
import { TileGrid } from '@wcpos/components/tile-grid';

import { useAppInfo } from '../../../hooks/use-app-info';
import { useT } from '../../../contexts/translations';
import { convertUTCStringToLocalDate } from '../../../hooks/use-local-date';
import { useRegisterBinding } from '../../../services/register/use-register-binding';
import {
	calendarDate,
	resolveDayTimezone,
	storeDayBounds,
	useStoreDay,
	zoneOptions,
} from '../../../hooks/use-store-day';
import { useServerFeature } from '../hooks/use-server-feature';
import { ManagementBar } from '../components/management-bar';
import { Bar, ClosuresCashierChip } from './bar';
import { ScopeRow } from './scope-row';
import { DateButton } from './date-button';
import { TillStrip } from './till-strip';
import { Closures } from './closures';
import { ClosurePanel } from './closures/closure-panel';
import { CoveredPage } from './covered-page';
import { ReportsProvider, ReportsRefunds, ReportsScopeProvider, useReportsPeriod } from './context';
import {
	NO_STORE_SCOPE_ID,
	ReportsDirectoriesProvider,
	ReportsFilterScopeProvider,
	useReportsDirectories,
	useReportsFilterScope,
} from './scope';
import { HeroShell, SalesScope } from './hero';
import { Reports } from './reports';
import { NoStoreProvider } from './no-store';
import { useAppState } from '../../../contexts/app-state';
import { useUserCapabilities } from '../hooks/use-user-capabilities';
import { useUISettings } from '../contexts/ui-settings';
import {
	QueryStateProvider,
	useCollectionQueryHandle,
	useQueryState,
	useQueryStateActions,
} from '../../../query';
import { clampClosureScope, type ClosureScope, useLocalClosure } from './closures/use-closure-rows';
import { reportsRefreshCadence, useReportsRefresh } from './use-reports-refresh';

import type { FiltersOf, QueryStateOf } from '../../../query';

export type CustomersStackParamList = {
	Customers: undefined;
	AddCustomer: undefined;
	EditCustomer: { customerID: string };
};

const REPORTS_ALL_RESULTS_LIMIT = Number.MAX_SAFE_INTEGER;
const REPORT_SORT_FIELDS = [
	'status',
	'number',
	'customer_id',
	'total',
	'date_created_gmt',
	'date_modified_gmt',
	'date_completed_gmt',
	'date_paid_gmt',
	'payment_method',
] as const satisfies readonly SortFieldsByCollection['orders'][];
const DEFAULT_REPORT_SORT = { field: 'date_created_gmt', direction: 'desc' } as const;

function isReportSortField(field: unknown): field is SortFieldsByCollection['orders'] {
	return REPORT_SORT_FIELDS.some((sortField) => sortField === field);
}

function getInitialReportSort(
	sortBy: unknown,
	sortDirection: unknown
): QueryStateOf<'orders'>['sort'] {
	if (!isReportSortField(sortBy)) return DEFAULT_REPORT_SORT;

	return { field: sortBy, direction: sortDirection === 'asc' ? 'asc' : 'desc' };
}

type SalesScreenProps = {
	hasRoom: boolean;
	onRoomChange: (room: string) => void;
	onOpenClosure: (closure: ClosureRow) => void;
	/** The phone's Free closure pane goes over the Sales page, under the bar. */
	page?: React.ReactNode;
};

function ReportsScreenContent({ hasRoom, onRoomChange, onOpenClosure, page }: SalesScreenProps) {
	const router = useRouter();
	const t = useT();
	const ground = useGround();
	const state = useQueryState<'orders'>();
	const actions = useQueryStateActions<'orders'>();
	const { license } = useAppInfo();
	const directoryStores = useReportsDirectories().stores;
	const stores = directoryStores ?? [];
	const storeIds = stores.flatMap((row) => (row.id === undefined ? [] : [row.id]));
	const noStoreEnabled = !!license?.isPro && stores.length > 1;
	// The four handles are owned here (the effects retain them), above the refunds and
	// comparison boundaries, so a suspended or failed secondary read never drops a handle. A
	// failed sales read goes to the screen's boundary above this owner; its reset remounts the
	// owner, which reads afresh.
	const saleDayCorrection = useServerFeature('order_sale_day_correction');
	const salesOptions = {
		storeScope: 'sales' as const,
		...(saleDayCorrection ? { saleDayCorrection } : {}),
	};
	const handle = useCollectionQueryHandle('orders', state, salesOptions);
	const { comparisonFilter } = useReportsPeriod();
	// A handle is keyed by the state's canonical JSON, so an equal state is the same handle even
	// unmemoised; the memo only saves building the key on every render.
	const { from: comparisonFrom, to: comparisonTo } = comparisonFilter;
	const comparisonState = React.useMemo(
		() => ({
			...state,
			filters: { ...state.filters, dateRange: { from: comparisonFrom, to: comparisonTo } },
		}),
		[state, comparisonFrom, comparisonTo]
	);
	const comparisonHandle = useCollectionQueryHandle('orders', comparisonState, salesOptions);
	const {
		search,
		limit,
		filters: { dateRange },
	} = state;
	const refundsState = React.useMemo<QueryStateOf<'refunds'>>(
		() => ({
			search,
			limit,
			sort: { field: 'date_created_gmt', direction: 'desc' },
			filters: { dateRange },
		}),
		[search, limit, dateRange]
	);
	const refundsHandle = useCollectionQueryHandle('refunds', refundsState);
	// All stores keeps the bound till's day, zone and formats (`useStoreDay(0)` could pick a
	// directory store 0).
	const { storeId, allStores, noStore } = useReportsFilterScope();
	const { presets, timezone, rangeToFilter } = useStoreDay(storeId);
	const { store, site } = useAppState();
	const range = state.filters.dateRange;
	// Only the sales handle is re-read; the comparison and refunds handles read once per mount.
	const refreshRange = {
		from: range?.from ? convertUTCStringToLocalDate(range.from) : undefined,
		to: range?.to ? convertUTCStringToLocalDate(range.to) : undefined,
	};
	// Read again when a timer pass runs: nothing re-renders this screen at the store's midnight.
	const quietRefresh = useReportsRefresh(handle, () =>
		reportsRefreshCadence(refreshRange, presets().today)
	);
	const day = (value: string | undefined, fallback: Date) =>
		format(
			value ? convertUTCStringToLocalDate(value) : fallback,
			'yyyy-MM-dd',
			zoneOptions(timezone)
		);
	const scope = {
		from: day(range?.from, presets().today.from),
		to: day(range?.to, presets().today.to),
		registerId: state.filters.register ?? '',
		storeId: allStores ? 0 : noStore ? NO_STORE_SCOPE_ID : storeId,
		cashier: state.filters.cashier === undefined ? undefined : Number(state.filters.cashier),
	};
	const dayWindow = (next: ClosureScope) => {
		const nextStoreId = next.storeId ?? storeId;
		const nextStore =
			nextStoreId === undefined ||
			nextStoreId === 0 ||
			nextStoreId === NO_STORE_SCOPE_ID ||
			nextStoreId === store?.id
				? store
				: stores.find((row) => row.id === nextStoreId);
		// A store switch must use the new zone before the query rerenders useStoreDay.
		const { timezone: nextZone } = resolveDayTimezone(nextStore, site);
		const dayBounds = (value: string) => storeDayBounds(calendarDate(parseISO(value)), nextZone);
		return rangeToFilter({ from: dayBounds(next.from).from, to: dayBounds(next.to).to });
	};
	const select = (next: ClosureScope) => {
		actions.setFilter('dateRange', dayWindow(next));
		actions.setFilter('register', next.registerId || undefined);
		actions.setFilter(
			'store',
			next.storeId === undefined
				? state.filters.store
				: next.storeId === NO_STORE_SCOPE_ID
					? noStoreFilter(storeIds)
					: String(next.storeId || 'woocommerce-pos')
		);
		actions.setFilter('cashier', next.cashier === undefined ? undefined : String(next.cashier));
	};
	// The notice counts the window its View opens: No store keeps the bound till's day.
	const noStoreScope = { ...scope, storeId: NO_STORE_SCOPE_ID, registerId: '' };
	const noStoreRange = dayWindow(noStoreScope);
	const noStoreState = React.useMemo(
		() =>
			noStoreEnabled
				? {
						...state,
						filters: {
							...state.filters,
							dateRange: noStoreRange,
							store: noStoreFilter(storeIds),
							register: undefined,
						},
					}
				: state,
		[state, noStoreEnabled, storeIds, noStoreRange]
	);
	const noStoreHandle = useCollectionQueryHandle('orders', noStoreState, salesOptions);
	const currentNoStoreFilter = noStoreFilter(storeIds);
	// Stores added or removed while No store stays selected move the sales, comparison and
	// refunds scope with the directory, as the notice's count already does.
	React.useEffect(() => {
		if (noStore && directoryStores !== undefined && state.filters.store !== currentNoStoreFilter) {
			actions.setFilter('store', currentNoStoreFilter);
		}
	}, [noStore, directoryStores, state.filters.store, currentNoStoreFilter, actions]);
	const date = (
		<DateButton
			scope={scope}
			onScopeChange={select}
			storeId={storeId}
			lockedScopeName={t('reports.earlier_days')}
		/>
	);
	const strip = (
		<TillStrip
			onOpenClosures={hasRoom ? () => onRoomChange('closures') : undefined}
			onOpenClosure={onOpenClosure}
		/>
	);
	return (
		<NoStoreProvider
			handle={noStoreHandle}
			enabled={noStoreEnabled}
			onView={() => select(noStoreScope)}
		>
			<Bar room="sales" onBack={() => onRoomChange('sales')} scope={scope} onScopeChange={select} />
			<View className="min-h-0 flex-1">
				{/* The date button stays available while the first orders load: it is the only way out
				    of a slow or stuck range, so the loading shell carries the same scope row. A later
				    query keeps the previous figures until it answers (the provider's drawn handle).
				    The till strip scrolls with the page as its first row (owner, 2026-10-18), outside
				    the date: it always shows the till now, and is the way into Closures. */}
				<CoveredPage cover={page}>
					<Suspense
						fallback={
							// The same scrolling shell as the settled page: on a short phone the strip
							// can push the date button below the fold (Codex, #2720).
							<View className="min-h-0 flex-1">
								<ScrollView className="flex-1" contentContainerClassName={cn(ground.gap, ground.p)}>
									{strip}
									<SalesScope date={date} settled={false} />
									<HeroShell />
								</ScrollView>
							</View>
						}
					>
						<ReportsProvider
							handle={handle}
							comparisonHandle={comparisonHandle}
							refundsHandle={refundsHandle}
							quietRefresh={quietRefresh}
						>
							<ErrorBoundary
								FallbackComponent={() => <Reports date={date} header={strip} />}
								resetKeys={[refundsHandle, handle]}
								// A new sales query can leave the failed refunds handle in place: the
								// reset asks the engine again rather than rethrowing the old failure.
								onReset={() => refundsHandle.retry()}
							>
								<React.Suspense fallback={<Reports date={date} header={strip} />}>
									<ReportsRefunds>
										<Reports date={date} header={strip} />
									</ReportsRefunds>
								</React.Suspense>
							</ErrorBoundary>
						</ReportsProvider>
					</Suspense>
				</CoveredPage>
			</View>
		</NoStoreProvider>
	);
}

/**
 *
 */
function SalesScreen({ hasRoom, onRoomChange, onOpenClosure, page }: SalesScreenProps) {
	const { uiSettings } = useUISettings('reports-orders');
	const { wpCredentials, store } = useAppState();
	const binding = useRegisterBinding();
	const { license } = useAppInfo();
	const { caps } = useUserCapabilities();
	const { presets, rangeToFilter, timezone } = useStoreDay();
	const cashierScopeID = String(wpCredentials?.id);
	const storeScopeID = store?.id ? String(store.id) : 'woocommerce-pos';
	// Free sees today only, so its query is keyed by the store day and re-keyed at the store's
	// midnight: left open overnight, the page must not keep serving yesterday behind locked controls.
	const storeToday = format(presets().today.from, 'yyyy-MM-dd', zoneOptions(timezone));
	const [, rollover] = React.useReducer((n: number) => n + 1, 0);
	// The timer is an external system: it fires once at the end of the store day to re-render.
	React.useEffect(() => {
		if (license?.isPro) return;
		const wait = Math.max(1_000, presets().today.to.getTime() - Date.now() + 1_000);
		const id = setTimeout(rollover, wait);
		return () => clearTimeout(id);
	}, [license?.isPro, presets, storeToday]);
	const initialFilters: Partial<FiltersOf<'orders'>> = {
		...(!license?.isPro && { register: binding.registerId || 'unbound' }),
		dateRange: rangeToFilter(presets().today),
		store: storeScopeID,
	};
	const initialSort = getInitialReportSort(uiSettings.sortBy, uiSettings.sortDirection);

	return (
		<QueryStateProvider
			// The plan is part of the key: a licence that drops to Free remounts the query on
			// today and the bound register instead of keeping a Pro-chosen scope alive. The own-sales
			// scope is too: a filter chosen before the scope was lost must not survive behind a hidden
			// chip, so the query remounts on the resting scope.
			key={`${cashierScopeID}:${storeScopeID}:${license?.isPro ? 'pro' : `free:${binding.registerId || 'unbound'}:${storeToday}:${timezone}`}:${caps.canViewOthersSales ? 'all' : 'own'}`}
			collection="orders"
			initialPageSize={REPORTS_ALL_RESULTS_LIMIT}
			initialSort={initialSort}
			initialFilters={initialFilters}
		>
			<ErrorBoundary>
				<Suspense>
					<ReportsFilterScopeProvider>
						<ReportsScopeProvider>
							<ReportsScreenContent
								hasRoom={hasRoom}
								onRoomChange={onRoomChange}
								onOpenClosure={onOpenClosure}
								page={page}
							/>
						</ReportsScopeProvider>
					</ReportsFilterScopeProvider>
				</Suspense>
			</ErrorBoundary>
		</QueryStateProvider>
	);
}

function ReportsShell({
	pressed,
	onOpenClosure,
}: {
	pressed: ClosureRow | null;
	onOpenClosure: (closure: ClosureRow) => void;
}) {
	const t = useT();
	const phone = useIsPhone();
	const ground = useGround();
	const router = useRouter();
	const params = useLocalSearchParams<{
		closureId?: string;
		businessDay?: string;
		openedAt?: string;
		registerId?: string;
	}>();
	const { license } = useAppInfo();
	const hasRoom = !!license?.isPro;
	const [room, setRoom] = React.useState(hasRoom && params.closureId ? 'closures' : 'sales');
	if (!hasRoom && room === 'closures') setRoom('sales');
	const onRoomChange = (next: string) => {
		if (next !== 'closures' || hasRoom) setRoom(next);
	};
	const held = !hasRoom && pressed && pressed.id === params.closureId ? pressed : null;
	const local = useLocalClosure(hasRoom || held ? undefined : params.closureId);
	const row = held ?? local.row;
	const onClose = () => router.setParams({ closureId: undefined });
	// Consume an unresolved external route so it cannot keep reopening a missing document; a
	// failed read keeps the route, since nothing proved the closure absent.
	React.useEffect(() => {
		if (!hasRoom && params.closureId && !held && local.status === 'missing')
			router.setParams({ closureId: undefined });
	}, [hasRoom, params.closureId, held, local.status, router]);
	const [selection, setSelection] = React.useState<ClosureScope | null>(null);
	const { store, wpCredentials } = useAppState();
	const binding = useRegisterBinding();
	const { presets, timezone } = useStoreDay();
	const today = format(presets().today.from, 'yyyy-MM-dd', zoneOptions(timezone));
	const closureDay = !hasRoom
		? today
		: (params.businessDay ??
			(params.openedAt
				? format(convertUTCStringToLocalDate(params.openedAt), 'yyyy-MM-dd', zoneOptions(timezone))
				: today));
	const initialScope = clampClosureScope(
		{
			from: license?.isPro ? closureDay : today,
			to: license?.isPro ? closureDay : today,
			// Pro starts an unbound device on All registers, matching Sales and the bar.
			// Free's 'unbound' means nothing until a register is chosen; the server refuses it as an id.
			registerId: license?.isPro
				? params.registerId || binding.registerId || ''
				: binding.registerId || 'unbound',
			storeId: store?.id,
			cashier: room === 'sales' ? wpCredentials?.id : undefined,
		},
		today
	);
	const outsideHistory = !!params.closureId && !!license?.isPro && initialScope.from !== closureDay;
	const scope = license?.isPro
		? (selection ?? initialScope)
		: { ...initialScope, cashier: selection?.cashier };
	// The phone's pane is a page in the Sales page's place, under the bar that pads the status-bar
	// inset, as the Pro room keeps its bar above its phone pane (Codex, #3058).
	const pane = row && <ClosurePanel key={row.id} row={row} onClose={onClose} />;
	return (
		// Each room's bar pads the safe-area inset and shows the held-session banner and the Free
		// strip under it, as every page bar does.
		<View className="flex-1">
			<ErrorBoundary>
				<Suspense>
					{!(hasRoom && room === 'closures') ? (
						<>
							<SalesScreen
								hasRoom={hasRoom}
								onRoomChange={onRoomChange}
								onOpenClosure={onOpenClosure}
								page={phone ? pane || undefined : undefined}
							/>
							{!phone && pane}
						</>
					) : (
						<>
							<Bar
								room="closures"
								onBack={() => setRoom('sales')}
								scope={scope}
								onScopeChange={setSelection}
							/>
							<Closures
								renderScopeRow={({ actions }) => (
									<View
										// The row under the bar brings the page gutter between the bar's
										// controls and its own, at every width; the Closures body's `p-gutter`
										// brings the gutter below.
										className={cn(ground.px, ground.pt)}
									>
										<ScopeRow
											testID="reports-scope-row"
											date={
												<DateButton
													scope={scope}
													onScopeChange={setSelection}
													storeId={scope.storeId}
													// Re-keyed by plan: a deep link's lock or history hint must not outlive the plan it was computed for.
													key={license?.isPro ? 'pro' : 'free'}
													lockedScopeName={t('reports.earlier_closures')}
													initialHistoryLimit={outsideHistory}
												/>
											}
											chips={
												phone ? (
													<TileGrid columns={2}>
														<ClosuresCashierChip
															stretch
															scope={scope}
															onScopeChange={setSelection}
														/>
													</TileGrid>
												) : (
													<ClosuresCashierChip scope={scope} onScopeChange={setSelection} />
												)
											}
											actions={actions}
										/>
									</View>
								)}
								scope={scope}
								initialClosureId={outsideHistory ? undefined : params.closureId}
								onClose={() => router.setParams({ closureId: undefined })}
							/>
						</>
					)}
				</Suspense>
			</ErrorBoundary>
		</View>
	);
}

export function ReportsScreen() {
	const { closureId } = useLocalSearchParams<{ closureId?: string }>();
	// Clearing a consumed link keeps the current room; a new link resets its selection.
	const [link, setLink] = React.useState({ closureId, key: 0 });
	if (link.closureId !== closureId) {
		setLink({ closureId, key: closureId ? link.key + 1 : link.key });
	}
	// The strip hands over the row it drew, local or the server's: Free opens that row without a
	// local read, so a closure this device never held still opens (CodeRabbit, #3058). It lives
	// above the re-key, which a strip press is.
	const [pressed, setPressed] = React.useState<ClosureRow | null>(null);
	const router = useRouter();
	const openClosure = (closure: ClosureRow) => {
		setPressed(closure);
		router.setParams({
			closureId: closure.id,
			businessDay: closure.business_day,
			openedAt: closure.opened_at,
			registerId: closure.register_id,
		});
	};
	const { caps } = useUserCapabilities();
	const t = useT();
	const ground = useGround();
	return caps.canViewReports ? (
		<ReportsDirectoriesProvider>
			<ReportsShell key={link.key} pressed={pressed} onOpenClosure={openClosure} />
		</ReportsDirectoriesProvider>
	) : (
		<View className="flex-1">
			<ManagementBar title={t('common.reports')} testID="reports-bar" />
			<Text testID="reports-denied" className={ground.p}>
				{t('reports.no_access')}
			</Text>
		</View>
	);
}
