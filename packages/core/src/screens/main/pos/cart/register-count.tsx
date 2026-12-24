import * as React from 'react';
import { ScrollView, View } from 'react-native';

import { useObservableState } from 'observable-hooks';
import { FormProvider, useForm, useWatch } from 'react-hook-form';

import { Button, ButtonText } from '@wcpos/components/button';
import { Checkbox } from '@wcpos/components/checkbox';
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@wcpos/components/dialog';
import { FormItem, FormLabel } from '@wcpos/components/form/common';
import { FormFieldContext } from '@wcpos/components/form/context';
import { HStack } from '@wcpos/components/hstack';
import { Input } from '@wcpos/components/input';
import { decimalRow, DIGIT_ROWS, Keypad } from '@wcpos/components/keypad';
import { typeDecimal } from '@wcpos/components/lib/decimal-entry';
import { useIsPhone } from '@wcpos/components/lib/device';
import { TONE } from '@wcpos/components/lib/tone';
import { cn } from '@wcpos/components/lib/utils';
import { IconButton } from '@wcpos/components/icon-button';
import { ToneDisc } from '@wcpos/components/tone-disc';
import { Icon } from '@wcpos/components/icon';
import { Notice } from '@wcpos/components/notice';
import { PressableSurface } from '@wcpos/components/pressable-surface';
import { Text } from '@wcpos/components/text';
import { TileGrid } from '@wcpos/components/tile-grid';
import { fromMinor } from '@wcpos/order-math';
import { isSentAwayFromTill, useDocField } from '@wcpos/query';
import { type CloseResult, countRecorded, joinedSessions } from '@wcpos/query/register-session';

import { useOpenOrdersHandle } from '../contexts/current-order/use-open-orders-handle';
import { recordRegisterFact, useRegisterActor } from '../../../../services/register-session/audit';
import { useStoreSession } from '../../../../contexts/app-state';
import { useT } from '../../../../contexts/translations';
import { useRegisterSession } from '../../../../services/register-session/use-register-session';
import { useCurrencyFormat } from '../../hooks/use-currency-format';
import { ApproveSheet } from './approve-sheet';
import { RefusedCloseNotice } from './refused-close-notice';
import { DenominationTile, RegisterAmount } from '../../components/register-count';
import { denominations } from '../../../../services/register-session/count-denominations';
import { countDecision, keptCount } from '../../../../services/register-session/count-decision';
import {
	countDecimals,
	denominationTotal,
	seedAmount,
	varianceAmount,
} from '../../../../services/register-session/count-money';

import type { ClosureCount } from './closure-written';

export function RegisterCount({
	description,
	onBack,
	onClosed,
	onBusyChange,
	side,
}: {
	side?: 'left' | 'right';
	description: React.ReactNode;
	onBack: () => void;
	onClosed: (count: ClosureCount) => void;
	/** The close in flight: the panel refuses its own dismissal meanwhile (Codex, #3073). */
	onBusyChange?: (busy: boolean) => void;
}) {
	const {
		session,
		actions,
		expected,
		blind,
		binding,
		varianceThreshold,
		unsyncedCount,
		figuresPending,
		refusedClose,
		sessionUnreachable,
		lastClosure,
		refusedCash: refusedRows,
		allowed,
	} = useRegisterSession();
	const joined = useObservableState(joinedSessions);
	const { store, wpCredentials } = useStoreSession();
	const openOrders = useOpenOrdersHandle(wpCredentials.id, store.id, binding.registerId);
	// A sent invoice has left the till (#3999): it is not a cart still open here.
	const carts = React.useSyncExternalStore(
		openOrders.subscribe,
		() =>
			openOrders.value.hits.filter(
				(hit) => !isSentAwayFromTill(hit.record.payload as Parameters<typeof isSentAwayFromTill>[0])
			).length
	);
	const actor = useRegisterActor();
	const phone = useIsPhone();
	const currency = useDocField(store, (value) => value.currency);
	const separator = useDocField(store, (value) => value.price_decimal_sep) || '.';
	const decimals = countDecimals(useDocField(store, (value) => value.price_num_decimals));
	const noteForm = useForm({ defaultValues: { note: session?.count_note ?? '' } });
	const note = useWatch({ control: noteForm.control, name: 'note' });
	const noteId = React.useId();
	const noteRef = React.useRef<React.ComponentRef<typeof Input.InputField>>(null);
	const [cash, setCash] = React.useState(seedAmount(session?.counted?.cash, decimals) ?? '');
	const [keypadOpen, setKeypadOpen] = React.useState(true);
	// The amount and its keypad are one focus region: on the web a key takes focus before its press
	// lands, and a cashier may enter the count by keys alone, so the keypad collapses when focus
	// LEAVES the region (to the note, a tile, the footer), never on a move within it (Codex, #3356).
	const regionRef = React.useRef<React.ComponentRef<typeof View>>(null);
	const leaveRegion = (event?: { nativeEvent?: unknown }) => {
		const next = (event?.nativeEvent as { relatedTarget?: unknown } | undefined)?.relatedTarget;
		const region = regionRef.current as unknown as { contains?: (node: unknown) => boolean } | null;
		if (next && region?.contains?.(next)) return;
		if (valid) setKeypadOpen(false);
	};
	const [pieces, setPieces] = React.useState<Record<string, number>>(() =>
		Object.fromEntries(
			(session?.count_denominations ?? []).map(({ value, pieces }) => [value, pieces])
		)
	);
	const [others, setOthers] = React.useState<Record<string, string>>(() =>
		Object.fromEntries(
			Object.entries(session?.counted ?? {}).filter(([method]) => method !== 'cash')
		)
	);
	// An interrupted close's count is already written: closing again uses it, so it shows, locked.
	const recorded = countRecorded(session);
	// A refused close (#2016) starts from the count it kept, also when the refusal lands after the
	// pane mounted: the close leaves no current session until the store answers. So does a recorded
	// count, also when the session loads after the pane mounted.
	const prefill = React.useEffectEvent(() => {
		if (!session) return;
		const kept = keptCount(session, lastClosure);
		setCash(seedAmount(kept.counted.cash, decimals) ?? '');
		setOthers(
			Object.fromEntries(Object.entries(kept.counted).filter(([method]) => method !== 'cash'))
		);
		const tiles = kept.denominations ?? (recorded ? (session.count_denominations ?? []) : null);
		if (tiles) setPieces(Object.fromEntries(tiles.map(({ value, pieces }) => [value, pieces])));
		// The closure takes a recorded count's note as well, so it shows here, locked with the rest.
		const savedNote = kept.note ?? (recorded ? (session.count_note ?? '') : undefined);
		if (savedNote !== undefined) noteForm.setValue('note', savedNote);
	});
	React.useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- the refusal is the store's async reply, often after mount; the kept count seeds editable state once per refusal, so it cannot be derived without overwriting the cashier's edits.
		if (refusedClose || recorded) prefill();
	}, [refusedClose, recorded]);
	const [notesOpen, setNotesOpen] = React.useState(false);
	const [tendersOpen, setTendersOpen] = React.useState(false);
	const [approving, setApproving] = React.useState(false);
	const [busy, setBusy] = React.useState(false);
	const [error, setError] = React.useState('');
	const { format } = useCurrencyFormat();
	const t = useT();
	const amount = Object.keys(pieces).length
		? fromMinor(denominationTotal(pieces, decimals), decimals)
		: cash;
	const [acknowledgedKey, setAcknowledgedKey] = React.useState('');
	const decision = countDecision(
		session,
		{ expected, refusedCash: refusedRows, figuresPending, refusedClose },
		{ cash: amount, others, decimals, acknowledgedKey },
		{ blind, varianceThreshold }
	);
	const { valid, variance, counted, acknowledged, refusedCash } = decision;
	const toggleAcknowledged = () => setAcknowledgedKey(acknowledged ? '' : (refusedCash?.key ?? ''));
	// The sheet's confirm closes the session, so a refusal that lands while it is open sends the
	// count back for a new tick.
	React.useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect -- the refusal is the store's async reply; it lands while the sheet is open, so there is no event handler to close it from.
		if (!acknowledged) setApproving(false);
	}, [acknowledged]);
	const tone = variance < 0 ? TONE.bad : variance > 0 ? TONE.ok : TONE.muted;
	const bandClass = tone.band;
	const faces = denominations[currency ?? ''] ?? denominations.default;
	const countedDenominations = faces
		.filter((value) => (pieces[value] ?? 0) > 0)
		.map((value) => ({ value, pieces: pieces[value] }));
	const tenderLabel = (method: string) =>
		method === 'cash'
			? t('register.cash_counted_float_included')
			: method === 'card'
				? t('register.card_counted')
				: t('register.tender_counted', { method });
	const completed = ({ closure, kept }: CloseResult) =>
		onClosed({
			closure,
			kept:
				kept &&
				Object.entries(kept).map(([method, figure]) => ({
					tender: tenderLabel(method),
					amount: figure,
				})),
			counted: amount,
			expected: expected.cash ?? '0',
			blind,
		});
	const attempt = async (action: () => Promise<unknown>) => {
		setBusy(true);
		onBusyChange?.(true);
		setError('');
		try {
			await action();
		} catch {
			setError(t('register.count_failed'));
		} finally {
			setBusy(false);
			onBusyChange?.(false);
		}
	};
	const body = (
		<ScrollView
			className="flex-1"
			contentContainerClassName="gap-4 px-4 py-5"
			keyboardShouldPersistTaps="handled"
		>
			{/* The footer is this pane's Retry: it sends the count as edited here. */}
			{(refusedClose || sessionUnreachable) && (
				<RefusedCloseNotice
					forbidden={session?.sync_error === 'rest_forbidden'}
					onSetAside={
						allowed.setAside
							? () =>
									attempt(async () => {
										await actions.setAsideSession();
										onBack();
									})
							: undefined
					}
				/>
			)}
			{recorded && (
				<Notice tone="info" testID="count-recorded" title={t('register.count_recorded')} />
			)}
			<Text className="text-muted-foreground">{tenderLabel('cash')}</Text>
			{/* The region: a blur leaving the field or a key for a target outside it collapses the keypad. */}
			<View ref={regionRef} testID="count-entry" className="gap-4" onBlur={leaveRegion}>
				<RegisterAmount
					testID="count-amount"
					editable={!recorded}
					value={amount.replace('.', separator)}
					onChangeText={(value) => {
						setPieces({});
						setCash(value.replace(separator, '.'));
					}}
					onBlur={leaveRegion}
					onFocus={() => setKeypadOpen(true)}
					onPressIn={() => setKeypadOpen(true)}
				/>
				{keypadOpen ? (
					<View testID="count-keypad">
						<Keypad
							rows={[
								...DIGIT_ROWS,
								decimalRow(decimals > 0 ? separator : undefined, t('common.backspace')),
							].map((row) => row.map((key) => ({ ...key, disabled: recorded })))}
							fit={phone ? 'shrink' : 'tile'}
							testID="count"
							onPress={(key) => {
								// Leaving denomination entry starts a fresh count: the typed buffer behind the
								// tiles is stale and must not come back (Codex, #3356; ledger line 65). So does a
								// zero whose places are full (Clear writes 0.00): a digit could not join it.
								const tiles = Object.keys(pieces).length > 0;
								setPieces({});
								setCash((prev) => {
									const point = prev.indexOf('.');
									const fullZero =
										Number(prev) === 0 && point >= 0 && prev.length - point - 1 >= decimals;
									return typeDecimal(tiles || fullZero ? '' : prev, key, decimals);
								});
							}}
						/>
					</View>
				) : (
					<Text testID="count-tap-to-change" className="text-muted-foreground">
						{t('register.tap_amount_to_change')}
					</Text>
				)}
			</View>
			{!blind && valid && (
				<View testID="count-result" className="border-border rounded-tile border">
					<View className="min-h-row flex-row items-center justify-between px-3">
						<Text className="text-muted-foreground">{t('register.expected_label')}</Text>
						<Text className="tabular-nums">{format(Number(expected.cash ?? '0'))}</Text>
					</View>
					<View
						testID="count-band"
						className={cn('min-h-row flex-row items-center justify-between px-3', bandClass)}
					>
						<HStack className="items-center gap-2">
							<View testID={variance === 0 ? 'count-exact' : undefined}>
								<Icon
									name={variance < 0 ? 'arrowDown' : variance > 0 ? 'arrowUp' : 'check'}
									className={tone.text}
								/>
							</View>
							<Text className="font-semibold">
								<Text className="capitalize">
									{variance < 0
										? t('register.short')
										: variance > 0
											? t('register.over')
											: t('register.exact')}
								</Text>
							</Text>
						</HStack>
						<Text testID="count-variance" className="font-semibold tabular-nums">
							{varianceAmount(variance, decimals, format)}
						</Text>
					</View>
				</View>
			)}
			<FormProvider {...noteForm}>
				<FormFieldContext.Provider value={{ name: 'note' }}>
					<FormItem className="gap-2" nativeID={noteId}>
						<FormLabel onPress={() => noteRef.current?.focus()}>
							{t('register.count_note')}
						</FormLabel>
						<Input.Root className="h-tile">
							<Input.InputField
								ref={noteRef}
								aria-labelledby={`${noteId}-form-item`}
								testID="count-note"
								editable={!recorded}
								value={note}
								onChangeText={(value) => noteForm.setValue('note', value)}
								placeholder={t('register.count_note_placeholder')}
							/>
						</Input.Root>
					</FormItem>
				</FormFieldContext.Provider>
			</FormProvider>
			{figuresPending && (
				<Notice
					tone="info"
					title={t('register.figures_after_sync')}
					testID="count-figures-pending"
				/>
			)}
			{decision.approvalNeeded && (
				<Notice
					tone="warning"
					icon="lock"
					title={
						session?.approval_required
							? t('register.approval_needed')
							: t('register.over_limit_manager', { amount: format(Number(varianceThreshold)) })
					}
					testID="count-manager-line"
				/>
			)}
			<View className="border-border border-t">
				<Button
					testID="count-denominations"
					variant="ghost"
					className="flex-row justify-start gap-2 px-0"
					onPress={() => setNotesOpen(!notesOpen)}
				>
					<Icon
						name={notesOpen ? 'chevronDown' : 'chevronRight'}
						className="text-muted-foreground"
					/>
					<ButtonText>{t('register.count_by_denominations')}</ButtonText>
				</Button>
			</View>
			{notesOpen && (
				<View className="gap-2">
					<TileGrid columns={4}>
						{faces.map((value) => (
							<DenominationTile
								key={value}
								value={value}
								pieces={pieces[value] ?? 0}
								disabled={recorded}
								add={(n) => {
									setPieces((previous) => ({ ...previous, [value]: (previous[value] ?? 0) + n }));
									setKeypadOpen(false);
								}}
							/>
						))}
					</TileGrid>
					<Button
						testID="count-clear"
						disabled={recorded}
						variant="ghost"
						className="self-end"
						onPress={() => {
							setPieces({});
							setCash('0.00');
						}}
					>
						{t('register.clear')}
					</Button>
				</View>
			)}
			<View className="border-border border-t">
				<Button
					testID="count-other-tenders"
					variant="ghost"
					className="flex-row justify-start gap-2 px-0"
					onPress={() => setTendersOpen(!tendersOpen)}
				>
					<Icon
						name={tendersOpen ? 'chevronDown' : 'chevronRight'}
						className="text-muted-foreground"
					/>
					<ButtonText>{t('register.other_tenders')}</ButtonText>
				</Button>
			</View>
			{tendersOpen &&
				Object.keys(expected)
					.filter((method) => method !== 'cash')
					.map((method) => (
						<View key={method} className="gap-2">
							<Text>{tenderLabel(method)}</Text>
							<RegisterAmount
								testID={`count-tender-${method}`}
								editable={!recorded}
								value={others[method] ?? ''}
								onChangeText={(value) => setOthers({ ...others, [method]: value })}
							/>
						</View>
					))}
			{refusedCash && (
				<Notice
					tone="warning"
					live={false}
					testID="count-refused-cash"
					title={t('register.refused_cash_title', { amount: format(Number(refusedCash.total)) })}
					description={t('register.refused_cash_body')}
				>
					{/* The row is the checkbox; the mark only draws its state. */}
					<PressableSurface
						testID="count-refused-cash-ack"
						role="checkbox"
						selected={acknowledged}
						wash="none"
						onPress={toggleAcknowledged}
						className="min-h-ctl flex-row items-center gap-2"
					>
						<Checkbox
							checked={acknowledged}
							onCheckedChange={toggleAcknowledged}
							className="pointer-events-none"
						/>
						<Text>{t('register.refused_cash_ack')}</Text>
					</PressableSurface>
				</Notice>
			)}
			{unsyncedCount > 0 && (
				<Notice
					tone="info"
					testID="count-unsynced"
					title={t('register.unsynced_sales_closure_records', { count: unsyncedCount })}
				/>
			)}
			{session &&
				joined
					.get(session.id)
					?.map(({ id, counted_float }) =>
						counted_float != null ? (
							<Notice
								key={id}
								tone="info"
								testID="count-joined-float"
								title={t('register.joined_float', { amount: format(Number(counted_float)) })}
							/>
						) : null
					)}
			{carts > 0 && (
				<Notice
					tone="warning"
					testID="count-open-carts"
					title={t('register.open_carts_wait', { count: carts })}
				/>
			)}
			{!!error && (
				<Text testID="count-error" className="text-bad">
					{error}
				</Text>
			)}
			{approving && (
				<ApproveSheet
					side={side}
					counted={counted}
					note={note}
					denominations={countedDenominations}
					onClosed={completed}
					onOpenChange={setApproving}
				/>
			)}
		</ScrollView>
	);
	return (
		<>
			<DialogHeader className="flex-row items-center gap-3">
				<IconButton
					name="chevronLeft"
					testID="count-back"
					disabled={busy}
					accessibilityLabel={t('register.back_to_selling')}
					onPress={() =>
						attempt(async () => {
							// A session the store no longer has is never abandoned, only set aside (#3753).
							if (allowed.abandonOnLeave) await actions.backToSelling();
							onBack();
						})
					}
				/>
				<ToneDisc tone="muted" icon="register" size="sm" />
				<View className="min-w-0 flex-1">
					<DialogTitle>
						{t('register.close_register_title', { name: binding.registerName })}
					</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</View>
			</DialogHeader>
			{body}
			<DialogFooter
				size="lg"
				intent={{
					label: {
						approve: t('register.approve_and_close'),
						retry: t('register.retry'),
						close: t('register.close_and_print'),
					}[decision.intent],
					testID: 'count-close',
					loading: busy,
					// A session the store no longer has is set aside, never closed (#3753).
					disabled: !decision.closeAllowed || sessionUnreachable,
					onPress: () => {
						if (decision.overThreshold)
							recordRegisterFact({
								kind: 'variance-over-threshold',
								actor,
								sessionId: session?.id,
								registerId: session?.register_id,
								variance: fromMinor(variance, decimals),
								threshold: varianceThreshold,
							});
						if (decision.intent === 'approve') setApproving(true);
						else
							void attempt(async () => {
								completed(
									await actions.closeSession({ counted, note, denominations: countedDenominations })
								);
							});
					},
				}}
			/>
		</>
	);
}
