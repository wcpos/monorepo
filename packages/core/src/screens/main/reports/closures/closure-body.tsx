import * as React from 'react';
import { View } from 'react-native';

import get from 'lodash/get';

import { AmountFigure } from '@wcpos/components/amount-figure';
import { Badge } from '@wcpos/components/badge';
import { Button } from '@wcpos/components/button';
import { DialogDescription, DialogTitle } from '@wcpos/components/dialog';
import { Icon } from '@wcpos/components/icon';
import { cn } from '@wcpos/components/lib/utils';
import { MenuRow } from '@wcpos/components/menu-row';
import { Notice } from '@wcpos/components/notice';
import { Text } from '@wcpos/components/text';
import { ToneDisc } from '@wcpos/components/tone-disc';
import { fromMinor, toMinor } from '@wcpos/order-math';
import { useDocField } from '@wcpos/query';
import { type ClosureRow, isLiveMovement } from '@wcpos/query/register-session';

import { useT } from '../../../../contexts/translations';
import { useViewedStore } from '../../../../hooks/use-store-day';
import { useRegisterNames } from '../../../../services/register/use-register-names';
import {
	buildClosureDocument,
	type ClosureContext,
	formatClosureDate,
} from '../../../../services/register-session/closure-document';
import { useClosureDocumentContext } from '../../../../services/register-session/use-closure-document-context';
import { closureResult, resultWord } from '../../../../services/register-session/closure-result';
import {
	incompleteLine,
	printedAsLine,
	titleNumber,
} from '../../../../services/register-session/incomplete-line';
import {
	countDecimals,
	varianceAmount,
	varianceText,
} from '../../../../services/register-session/count-money';
import { ReceiptBody } from '../../receipt/receipt-body';
import { PrinterSwitcher } from '../../receipt/printer-switcher';
import { TemplateSwitcher } from '../../receipt/template-switcher';

import type {
	Correction,
	RecordedFigures,
} from '../../../../services/register-session/settled-figures';
import type { useReceiptDocument } from '../../receipt/use-receipt-document';

const STATIC_ROW =
	'min-h-row border-border flex-row items-center justify-between gap-2 border-b px-2.5';
const ACTION_ROW = 'border-border rounded-none border-b';
const MUTED = 'text-muted-foreground';

type HeadingProps = {
	row: ClosureRow;
	settled: RecordedFigures;
	blind: boolean;
	document?: unknown;
	title?: string;
	leading?: React.ReactNode;
	testID?: string;
};

export function ClosureHeading(props: HeadingProps) {
	const { row, settled, blind, document, title, leading, testID } = props;
	const t = useT();
	const store = useViewedStore(row.store_id ?? 0);
	const storeName = useDocField(store, (value) => value.name);
	const destination = get(row.breakdowns, 'labels.carried_to_store_name');
	// The viewed store's registers, never the bound store's: a remote closure names its own till.
	const names = useRegisterNames(row.store_id ?? undefined);
	const context = useClosureDocumentContext(row.store_id ?? 0);
	const opened = formatClosureDate(row.opened_at, context);
	const closed = formatClosureDate(row.closed_at, context);
	const span =
		opened.date_ymd === closed.date_ymd
			? `${opened.weekday_short} ${Number(opened.day)} ${opened.month_short} ${opened.time}–${closed.time}`
			: `${opened.date} ${opened.time} → ${closed.date} ${closed.time}`;
	// The detail shows the SETTLED result: the closure after its corrections.
	const result = closureResult({ settled }, countDecimals(context.store.price_num_decimals));
	// The title has the number of the paper shown; the store may have filed it under another (#4482).
	const printedAs = printedAsLine(row, t);
	return (
		<>
			{leading}
			<ToneDisc size="sm" tone={blind ? 'muted' : result.kind === 'short' ? 'bad' : 'ok'} />
			<View testID={testID} className="min-w-0 flex-1 gap-1">
				<View className="flex-row items-center gap-2">
					<DialogTitle>
						{title ?? t('reports.closure_n', { n: titleNumber(row, document) })}
					</DialogTitle>
					{row.reason === 'store_switch' && (
						<Badge tinted variant="info" size="sm" testID="closure-carried-badge">
							<Text>
								{destination
									? t('register.carried_to', { store: String(destination) })
									: t('register.carried')}
							</Text>
						</Badge>
					)}
				</View>
				<DialogDescription>
					{/* place · register · when · closer; a missing place or register leaves no empty slot. */}
					{[storeName, String(row.breakdowns?.register_name || names[row.register_id] || ''), span]
						.filter(Boolean)
						.join(' · ')}
					{' · '}
					<Text className="text-foreground font-semibold">
						{String(row.breakdowns?.closed_by_name || t('register.unknown_cashier'))}
					</Text>
				</DialogDescription>
				{printedAs && (
					<Text testID="closure-printed-as" variant="key">
						{printedAs}
					</Text>
				)}
			</View>
		</>
	);
}

type BodyProps = Pick<HeadingProps, 'row' | 'settled' | 'blind' | 'testID'> & {
	doc: ReturnType<typeof useReceiptDocument>;
	touched: ReadonlySet<string>;
	corrections: readonly Correction[];
	context: ClosureContext;
	/** The prints so far; the host counts a reprint it just dispatched (Codex, #3036). */
	printCount?: number;
	/** Open from the start (the written moment); never for a blind cashier, whose paper stays held. */
	paperOpen?: boolean;
};

export function ClosureBody({
	row,
	doc,
	settled,
	touched,
	corrections,
	blind,
	context,
	testID,
	printCount = row.print_count,
	paperOpen = false,
}: BodyProps) {
	const t = useT();
	// Without the paper's number: the heading already names it (#4482).
	const incomplete = incompleteLine({ ...row, printed_number: null }, t, context.formatMoney);
	const [preview, setPreview] = React.useState(!!paperOpen && !blind);
	const format = (value: number) => context.formatMoney(String(value));
	const counted = settled.counted.cash ?? '0',
		expected = settled.expected.cash ?? '0';
	const decimals = countDecimals(context.store.price_num_decimals);
	// The detail shows the SETTLED result: the closure after its corrections.
	const result = closureResult({ settled }, decimals);
	const signed = varianceAmount(result.minor, decimals, format);
	const recorded = get(doc.receiptData, 'closure', row) as RecordedFigures;
	// The notice's recorded result is derived as the settled one is, so the two compare like with like.
	const before = closureResult({ settled: recorded }, decimals);
	// A row read back always carries breakdowns; a bare fixture may not.
	const breakdowns = row.breakdowns ?? {};
	const sales = settled.breakdowns ?? breakdowns;
	const discounts = sales.discounts as { count: number; amount: string } | undefined;
	const opening = breakdowns.opening_float as
		{ counted?: string | null; expected?: string } | undefined;
	const methods = (breakdowns.payment_methods ?? {}) as Record<
		string,
		{ method?: string; sales?: string; refunds?: string; corrections?: string; count?: number }
	>;
	const cash = Object.values(methods).find((method) => method.method === 'cash') ?? methods.cash;
	const cashCorrections = cash?.corrections ?? '0';
	const movements = (breakdowns.movements ?? []) as {
		id: string;
		type: string;
		amount?: string;
		reason?: string;
		voided_by?: string | null;
		voids?: string | null;
	}[];
	const active = movements.filter((row) => isLiveMovement(row, movements));
	const others = buildClosureDocument(
		{ ...row, expected: settled.expected },
		context
	).closure.tenders.filter(
		({ name }) => name !== 'cash' && Number(settled.expected[name] ?? 0) !== 0
	);
	const cashiers = (breakdowns.cashiers ?? []) as (string | { name: string })[];
	const recounts = corrections.filter((c) => c.type === 'recount').length;
	const settledArgs = {
		recorded: context.formatMoney(recorded.counted?.cash ?? '0'),
		result: varianceText(before.minor, decimals, format, t),
		settled: context.formatMoney(counted),
		count: recounts,
	};
	// Literal keys: the i18n ratchet refuses a computed one, and the catalogue needs each string.
	const correctionLabel: Record<Correction['type'], string> = {
		recount: t('reports.correction_recount'),
		late_sale: t('reports.late_sale'),
		late_refund: t('reports.late_refund'),
		late_movement: t('reports.late_movement'),
	};
	const documentError = doc.documentError && !doc.isOffline;
	const term = (label: string, suffix?: React.ReactNode, quiet?: boolean, strong?: boolean) => (
		<Text
			numberOfLines={1}
			className={cn('min-w-0 flex-1', quiet && MUTED, strong && 'font-semibold')}
		>
			{label}
			{suffix != null && suffix !== '' && <Text variant="key"> {suffix}</Text>}
		</Text>
	);
	const amount = (value: string, quiet?: boolean, strong?: boolean) =>
		!blind && (
			<Text className={cn('tabular-nums', quiet && MUTED, strong && 'font-semibold')}>{value}</Text>
		);
	const minus = (value: string) =>
		Number(value) ? `−${format(Math.abs(Number(value)))}` : format(0);
	const band = (label: string) => (
		<View className="h-band border-border justify-center border-b px-2.5">
			<Text variant="caption">{label}</Text>
		</View>
	);
	const figures = [
		['counted', t('register.counted'), context.formatMoney(counted)],
		['expected', t('register.expected_label'), context.formatMoney(expected)],
	].filter(([key]) => !blind || key === 'counted');
	return (
		<View testID={testID} className="gap-4">
			{!blind && (
				<AmountFigure
					testID="closure-figure-result"
					size="hero"
					center
					tone={result.tone === 'muted' ? 'default' : result.tone}
					eyebrow={`${t('register.variance')} · ${resultWord(result.kind, t, 'register')}`}
				>
					{signed}
				</AmountFigure>
			)}
			<View className="flex-row gap-2">
				{figures.map(([key, label, value]) => (
					<View key={key} className="border-border flex-1 rounded-lg border px-3 py-2.5">
						<Text variant="key">{label}</Text>
						<AmountFigure testID={`closure-figure-${key}`} size="tile">
							{value}
						</AmountFigure>
					</View>
				))}
			</View>
			{!!String(breakdowns.variance_note ?? '').trim() && (
				<Text testID="closure-variance-note" className={MUTED}>
					{t('closures.note')} · {String(breakdowns.variance_note)}
				</Text>
			)}
			{incomplete && <Notice tone="warning" testID="closure-incomplete" title={incomplete} />}
			{/* The notice names the recorded result, which is money: never for a blind cashier. */}
			{touched.size > 0 && !blind && (
				<Notice
					testID="closure-settled"
					tone="warning"
					// A late sale, refund or movement settles figures without a recount: say so, never "0 recounts".
					title={
						recounts > 0
							? t('reports.recorded_settled_line', settledArgs)
							: t('reports.recorded_settled_late', settledArgs)
					}
				/>
			)}
			<View>
				{band(t('reports.drawer'))}
				<View testID="closure-drawer">
					<View className={STATIC_ROW}>
						{term(
							t('register.float'),
							`${t('register.opened_at_by', { time: formatClosureDate(row.opened_at, context).time })} ${breakdowns.opened_by_name || t('register.unknown_cashier')}`
						)}
						{amount(context.formatMoney(opening?.counted ?? opening?.expected ?? '0'))}
					</View>
					<View className={STATIC_ROW}>
						{term(t('register.cash_sales'), cash?.count)}
						{amount(context.formatMoney(cash?.sales ?? '0'))}
					</View>
					<View className={STATIC_ROW}>
						{term(t('register.cash_refunds'), undefined, !Number(cash?.refunds))}
						{amount(minus(cash?.refunds ?? '0'), !Number(cash?.refunds))}
					</View>
					{!!Number(cashCorrections) && (
						<View testID="closure-drawer-corrections" className={STATIC_ROW}>
							{term(t('register.cash_corrections'))}
							{amount((Number(cashCorrections) < 0 ? minus : context.formatMoney)(cashCorrections))}
						</View>
					)}
					{(['paid_in', 'paid_out'] as const).map((type) => {
						const entries = active.filter((m) => m.type === type);
						const total = fromMinor(
							entries.reduce((sum, m) => sum + toMinor(m.amount ?? '0', 4), 0),
							4
						);
						const note =
							entries.length === 1 && entries[0].reason
								? `1 · ${entries[0].reason}`
								: entries.length || undefined;
						return (
							<View key={type} className={STATIC_ROW}>
								{term(
									type === 'paid_in' ? t('register.paid_in') : t('register.paid_out'),
									note,
									!Number(total)
								)}
								{amount(
									type === 'paid_out' ? minus(total) : context.formatMoney(total),
									!Number(total)
								)}
							</View>
						);
					})}
					{active.some((m) => m.type === 'no_sale') && (
						<View className={STATIC_ROW}>
							{term(t('register.no_sales'), undefined, true)}
							<Text className={`${MUTED} tabular-nums`}>
								{active.filter((m) => m.type === 'no_sale').length}
							</Text>
						</View>
					)}
					{/* A late sale, refund or movement moves Expected after the close: one signed term keeps the
					    ladder adding up, since the rows above are the recorded figures (Codex, #3036). */}
					{touched.has('expected.cash') && (
						<View testID="closure-late-corrections" className={STATIC_ROW}>
							{term(
								t('reports.late_corrections'),
								corrections.filter((c) => c.type !== 'recount').length
							)}
							{amount(
								(() => {
									const delta = toMinor(expected, 4) - toMinor(recorded.expected?.cash ?? '0', 4);
									return delta < 0
										? minus(fromMinor(delta, 4))
										: context.formatMoney(fromMinor(delta, 4));
								})()
							)}
						</View>
					)}
					<View className={STATIC_ROW}>
						{term(t('register.expected_in_drawer'), undefined, false, true)}
						{amount(context.formatMoney(expected), false, true)}
					</View>
					<View className={STATIC_ROW}>
						{term(
							t('register.counted'),
							touched.has('counted.cash') ? t('reports.settled') : undefined,
							false,
							true
						)}
						{amount(context.formatMoney(counted), false, true)}
					</View>
				</View>
				{others.length > 0 && (
					<>
						{band(t('register.other_tenders'))}
						{others.map(({ name, label }) => (
							<React.Fragment key={name}>
								<View className={STATIC_ROW}>
									{term(String(label))}
									{amount(context.formatMoney(settled.expected[name]))}
								</View>
								{/* A tender that was counted at the close (or recounted since) keeps its
								    count and result on the record, as the cash does (Codex, #3036). */}
								{settled.counted?.[name] != null && (
									<View testID={`closure-tender-counted-${name}`} className={STATIC_ROW}>
										{term(
											`${label} · ${t('register.counted')}`,
											[
												// The result names the expected by subtraction: never for a blind cashier.
												blind
													? ''
													: varianceText(
															closureResult({ settled }, decimals, name).minor,
															decimals,
															format,
															t
														),
												touched.has(`counted.${name}`) ? t('reports.settled') : '',
											]
												.filter(Boolean)
												.join(' · '),
											true
										)}
										{amount(context.formatMoney(settled.counted[name]), true)}
									</View>
								)}
							</React.Fragment>
						))}
					</>
				)}
				{band(t('reports.session'))}
				{cashiers.length > 0 && (
					<View className={STATIC_ROW}>
						{term(t('reports.document.cashiers'))}
						<Text className={MUTED}>
							{cashiers.map((c) => (typeof c === 'string' ? c : c.name)).join(' · ')}
						</Text>
					</View>
				)}
				{sales.transaction_count != null && settled.period_sales_total != null && (
					<View className={STATIC_ROW}>
						{term(t('reports.sales'))}
						{/* The settled total: a late-sale correction moves it with the expected figures. */}
						<Text className="tabular-nums">
							{String(sales.transaction_count)}
							{!blind && ` · ${context.formatMoney(settled.period_sales_total)}`}
						</Text>
					</View>
				)}
				{sales.items_sold != null && (
					<View className={STATIC_ROW}>
						{term(t('closures.items_sold'))}
						<Text className="tabular-nums">{sales.items_sold as string}</Text>
					</View>
				)}
				{discounts != null && (
					<View className={STATIC_ROW}>
						{term(t('closures.discounts'))}
						<Text className="tabular-nums">
							{discounts.count}
							{!blind && ` · ${context.formatMoney(discounts.amount)}`}
						</Text>
					</View>
				)}
				{sales.average_sale != null && (
					<View className={STATIC_ROW}>
						{term(t('closures.average_sale'))}
						{amount(context.formatMoney(String(sales.average_sale)))}
					</View>
				)}
				{breakdowns.drawer_openings != null && (
					<View className={STATIC_ROW}>
						{term(t('closures.drawer_openings'))}
						<Text className="tabular-nums">{String(breakdowns.drawer_openings)}</Text>
					</View>
				)}
				<MenuRow
					testID="closure-paper"
					disabled={blind}
					className={ACTION_ROW}
					onPress={() => setPreview(!preview)}
					label={t('register.closure_paper')}
					trailing={
						<>
							<Text variant="key" className="px-2.5 py-1">
								{/* Not a plural pair: the catalogue rule wants {count} in both forms, and "once" has none. */}
								{printCount === 1
									? t('reports.printed_once')
									: printCount
										? t('reports.printed_times', { count: printCount })
										: t('reports.not_printed')}
							</Text>
							<Icon name={preview ? 'chevronDown' : 'chevronRight'} size="sm" className={MUTED} />
						</>
					}
				/>
				{/* The load error stays visible with the fold closed: it is why Recount is disabled. */}
				{documentError && (
					<View className="gap-3 py-2">
						<Text testID="closure-document-error">{t('reports.load_failed')}</Text>
						<Button testID="closure-document-retry" variant="outline" onPress={doc.refetch}>
							{t('common.retry')}
						</Button>
					</View>
				)}
				{!blind && preview && !documentError && (
					<View className="gap-2 py-2">
						<View className="min-w-0 gap-2">
							<TemplateSwitcher
								templates={doc.templates}
								selectedId={doc.selectedTemplateId}
								onSelect={doc.setSelectedTemplateId}
								isOffline={doc.isOffline}
								alwaysVisible
							/>
							<PrinterSwitcher
								printers={doc.allPrinters}
								printerSelection={doc.printerSelection}
								resolvedPrinterId={doc.resolvedPrinter?.id ?? null}
								onSelect={doc.setPrinterSelection}
							/>
						</View>
						{/* The flow preview sets its own height; the panel's body scrolls it (Codex, #3036). */}
						<ReceiptBody doc={doc} hideSelects fullWidth />
					</View>
				)}
				{corrections.length > 0 && band(t('reports.corrections'))}
				{corrections.map((c) => (
					<View key={c.id} testID={`closure-correction-${c.id}`} className="gap-1 border-t pt-3">
						<Text className="font-semibold">{correctionLabel[c.type]}</Text>
						<Text>
							{c.actor.name}
							{c.approver ? ` · ${t('reports.approver', { name: c.approver.name })}` : ''}
						</Text>
						<Text>{c.reason}</Text>
						{/* The document's own date formatter: it already reads a Z or an explicit offset. */}
						<Text className="text-muted-foreground">
							{formatClosureDate(c.created_at, context).datetime}
						</Text>
					</View>
				))}
			</View>
		</View>
	);
}
