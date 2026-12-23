import * as React from 'react';
import { useWindowDimensions, View } from 'react-native';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'expo-router';
import { useFieldArray, useForm, useWatch } from 'react-hook-form';
import * as z from 'zod';

import {
	AlertDialog,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from '@wcpos/components/alert-dialog';
import { Form, FormField, FormTextarea } from '@wcpos/components/form';
import { MoneyList } from '@wcpos/components/money-list';
import { DialogBody, DialogFooter } from '@wcpos/components/dialog';
import { useIsPhone } from '@wcpos/components/lib/device';
import { MAX_FONT_SCALE, SCALE_STEPS } from '@wcpos/components/lib/scale';
import { useSpacingUnit } from '@wcpos/components/lib/use-spacing-unit';
import { Notice } from '@wcpos/components/notice';
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from '@wcpos/components/table';
import { SegmentedControl } from '@wcpos/components/segmented-control';
import { Text } from '@wcpos/components/text';
import { VStack } from '@wcpos/components/vstack';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import { hasUnverifiedMoney, readLedger } from '@wcpos/order-math';
import { type EngineRecord, useDocField, useRecordField } from '@wcpos/query';
import { roundingFeeLine } from '@wcpos/sync-core';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

import {
	calculateLineItemRefund,
	calculateLineItemRefunds,
	computeMaxRefundable,
	computeRemainingFeeTotal,
	computeRemainingRefundQuantity,
	formatLineItemRefundWithTax,
	formatRefundUnitPrice,
} from './calculate-refund';
import { classifyRefundFailure } from './refund-failure';
import { useRefundMutation } from './use-refund-mutation';
import { useAppState } from '../../../../contexts/app-state';
import { FormAmountField } from '../../components/amount-field';
import { useT } from '../../../../contexts/translations';
import { useTaxSettingsOptional } from '../../contexts/tax-rates/provider';
import { resolvePriceNumDecimals } from '../../contexts/tax-rates/resolve-price-num-decimals';
import {
	deriveRefundDestinationOptions,
	RefundDestination,
	supportsOriginalMethodRefund,
} from '../../hooks/payment-gateway-contract';
import { useCurrencyFormat } from '../../hooks/use-currency-format';
import { usePaymentGateways } from '../../hooks/use-payment-gateways';
import { useRestHttpClient } from '../../hooks/use-rest-http-client';
import { isStorageBlockedError, useStorageMoneyPathGuard } from '../../hooks/use-storage-health';
import {
	orderStoredValue,
	storeHeldOf,
} from '../../pos/checkout/payments/stored-value/order-stored-value';

const refundLogger = getLogger(['wcpos', 'mutations', 'refund']);

type OrderPayload = EngineRecord<'orders'>['payload'];
type RefundDetail = NonNullable<OrderPayload['refunds']>[number] & {
	amount?: string | number | null;
	line_items?: RefundDetailLine[];
	fee_lines?: RefundDetailLine[];
};
type RefundDetailLine = {
	id?: number;
	item_id?: number;
	quantity?: number | string;
	total?: string;
	meta_data?: { key?: string; value?: unknown }[];
};

interface Props {
	order: EngineRecord<'orders'>;
}

function createRefundFormSchema(dp: number, decimalQty: boolean) {
	const decimalPattern = dp === 0 ? /^\d+$/ : new RegExp(`^\\d+(\\.\\d{0,${dp}})?$`);

	return z
		.object({
			line_items: z.array(
				z.object({
					id: z.number(),
					name: z.string(),
					quantity: z.number(),
					remaining_quantity: z.number(),
					total: z.string(),
					total_tax: z.string(),
					taxes: z.array(z.object({ id: z.number(), total: z.string() })),
					refund_qty: decimalQty ? z.number().min(0) : z.number().int().min(0),
				})
			),
			custom_amount: z
				.string()
				.optional()
				.default('')
				.refine((v) => v === '' || decimalPattern.test(v), 'Invalid amount'),
			reason: z.string().optional().default(''),
			refund_destination: z.enum(['original_method', 'cash', 'manual']).default('cash'),
		})
		.superRefine(({ line_items }, ctx) => {
			line_items.forEach((item, index) => {
				if (item.refund_qty > item.remaining_quantity) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: 'Refund qty cannot exceed purchased qty',
						path: ['line_items', index, 'refund_qty'],
					});
				}
			});
		});
}

type RefundFormValues = z.infer<ReturnType<typeof createRefundFormSchema>>;

// One column map for the heads and the cells (F62). All five columns take a px floor (a style over
// the class), plus px-3: a number column at its head's longest word or its widest value, the product
// column at its head's longest word, its longest name word, or 20 units. Wider screens only: the
// table never scrolls; a phone shows two-line rows, no header (name; price × qty · input · amount).
const REFUND_COLUMNS = {
	product: 'min-w-0 flex-[3]',
	price: 'min-w-17 flex-1',
	qty: 'min-w-14 flex-1',
	refundQty: 'min-w-21 flex-1',
	refundAmount: 'min-w-23 flex-1',
} as const;
// The product column's own minimum, in spacing units.
const PRODUCT_MIN_UNITS = 20;

// Screen-reader-only text: a phone row's labels, which have no column head to name them.
const SR_ONLY = { position: 'absolute', width: 1, height: 1, overflow: 'hidden' } as const;

/** Renders the form used to calculate and submit an order refund. */
export function RefundOrderForm({ order }: Props) {
	const t = useT();
	const { store } = useAppState();
	const refundMutation = useRefundMutation();
	const { storageDegraded, blockIfDegraded } = useStorageMoneyPathGuard();
	const online = useOnlineStatus().status === 'online-website-available';
	const http = useRestHttpClient();
	const router = useRouter();
	const taxRates = useTaxSettingsOptional();
	const storeDp = useDocField(store, (value) => value.wc_price_decimals) as number | undefined;
	const decimalQty = useDocField(store, (value) => value.decimal_qty) === true;
	const taxDisplayCart = useDocField(store, (value) => value.tax_display_cart) as
		'incl' | 'excl' | undefined;
	const displayTax: 'incl' | 'excl' = taxDisplayCart === 'excl' ? 'excl' : 'incl';
	const dp = resolvePriceNumDecimals({
		contextDp: taxRates?.priceNumDecimals,
		storeDp,
	});
	const [loading, setLoading] = React.useState(false);
	// `loading` is state: two presses before a re-render both read false, and each refund mints its
	// own idempotency key, so both would refund. Set before the first await, released in `finally`.
	const submitting = React.useRef(false);
	const [confirmOpen, setConfirmOpen] = React.useState(false);
	const [providerRefusal, setProviderRefusal] = React.useState<{
		title: string;
		customAmount: string;
		quantities: string;
		amount: string;
	} | null>(null);
	const orderData = useRecordField(order, (record) => record.payload);
	const [refundDetails, setRefundDetails] = React.useState<RefundDetail[]>(() =>
		normalizeRefundDetails(orderData.refunds || [])
	);
	const storeHistoryOrderId = React.useRef<number | null>(null);
	const storeHistoryRefundIds = React.useRef<number[]>([]);
	const [refundDetailsLoading, setRefundDetailsLoading] = React.useState(Boolean(orderData.id));
	const [historyMissing, setHistoryMissing] = React.useState(false);
	const [historyAttempt, setHistoryAttempt] = React.useState(0);
	const spacingUnit = useSpacingUnit();
	const { fontScale } = useWindowDimensions();
	const isPhone = useIsPhone();
	const refundsFallback = JSON.stringify(orderData.refunds || []);
	const getRefundsFallback = React.useCallback(() => {
		const refunds = JSON.parse(refundsFallback) as RefundDetail[];
		return normalizeRefundDetails(Array.isArray(refunds) ? refunds : []);
	}, [refundsFallback]);

	const refundFormSchema = React.useMemo(
		() => createRefundFormSchema(dp, decimalQty),
		[dp, decimalQty]
	);
	const {
		gateway,
		loading: gatewaysLoading,
		error: gatewaysError,
	} = usePaymentGateways(orderData.payment_method || '');
	const { format } = useCurrencyFormat({
		currencySymbol: orderData.currency_symbol || '',
	});
	const refundOptions = React.useMemo(() => deriveRefundDestinationOptions(gateway), [gateway]);
	const isPosCash = orderData.payment_method === 'pos_cash';
	const awaitingGateway = gatewaysLoading && !isPosCash;
	// #3651: money recorded by hand against a provider method is never refunded through it.
	const originalBlocked = hasUnverifiedMoney(readLedger(orderData.meta_data));
	const originalEnabled = refundOptions[0]?.enabled && !originalBlocked;
	const defaultDestination: RefundDestination = isPosCash
		? 'cash'
		: originalEnabled
			? 'original_method'
			: gatewaysLoading || gatewaysError
				? 'cash'
				: !supportsOriginalMethodRefund(gateway)
					? 'manual'
					: 'cash';

	React.useEffect(() => {
		let mounted = true;

		if (!orderData.id) {
			// eslint-disable-next-line react-hooks/set-state-in-effect -- loader effect writing its result; pre-existing, surfaced when form.watch's compiler bailout went away. The component does not compile regardless (try/finally). Follow-up: derive the fallback instead of setting it.
			setRefundDetails(getRefundsFallback());
			setRefundDetailsLoading(false);
			return;
		}

		setRefundDetailsLoading(true);

		void http
			.get(`orders/${orderData.id}/refunds`, { params: { page: 1, per_page: 100 } })
			.then(async (response) => {
				if (!mounted) return;
				const firstPage = Array.isArray(response?.data) ? response.data : [];
				const totalPages = Number(response?.headers?.['x-wp-totalpages'] || 1) || 1;
				const remainingPages = await Promise.all(
					Array.from({ length: Math.max(0, totalPages - 1) }, (_, index) =>
						http
							.get(`orders/${orderData.id}/refunds`, {
								params: { page: index + 2, per_page: 100 },
							})
							.then((pageResponse) => (Array.isArray(pageResponse?.data) ? pageResponse.data : []))
					)
				);
				if (!mounted) return;
				const details = normalizeRefundDetails([...firstPage, ...remainingPages.flat()]);
				setRefundDetails(details);
				storeHistoryOrderId.current = orderData.id ?? null;
				storeHistoryRefundIds.current = details
					.map((refund) => refund.id)
					.filter((id): id is number => typeof id === 'number');
				setHistoryMissing(false);
				setRefundDetailsLoading(false);
			})
			.catch((error: unknown) => {
				// The refund limits fall back to the order's saved refunds; recorded so a
				// support case can see the store's history was not read.
				refundLogger.info('Refund history not loaded from the store; using the saved refunds', {
					context: { orderId: orderData.id, error: getErrorMessage(error) },
				});
				if (!mounted) return;
				// A reconnect reloads with a new client; the saved refunds carry no line detail.
				// A failed reload keeps the history already read from the store for this order
				// rather than show already-refunded units as refundable.
				// Only while that history holds exactly the refunds the order lists.
				const heldIds = storeHistoryRefundIds.current;
				const fallback = getRefundsFallback();
				if (
					storeHistoryOrderId.current === orderData.id &&
					heldIds.length === fallback.length &&
					fallback.every((refund) => typeof refund.id === 'number' && heldIds.includes(refund.id))
				) {
					setRefundDetailsLoading(false);
					return;
				}
				storeHistoryOrderId.current = null;
				storeHistoryRefundIds.current = [];
				setRefundDetails(fallback);
				setHistoryMissing(true);
				setRefundDetailsLoading(false);
			});

		return () => {
			mounted = false;
		};
	}, [getRefundsFallback, http, orderData.id, historyAttempt]);

	// Without the store's refund rows the lines' refunded quantities are unknown, so only an amount, which the refund totals still cap, may be refunded.
	const linesLocked = historyMissing && online;
	const retry = () => setHistoryAttempt((n) => n + 1);

	const previousRefundTotal = React.useMemo(() => {
		if (!refundDetails.length) return 0;
		return refundDetails.reduce((sum, r) => sum + Math.abs(parseFloat(r.total || '0')), 0);
	}, [refundDetails]);

	const maxRefundable = React.useMemo(
		() =>
			computeMaxRefundable(
				orderData.total || '0',
				refundDetails,
				dp,
				readLedger(orderData.meta_data)
			),
		[orderData.total, orderData.meta_data, refundDetails, dp]
	);
	// A full refund returns the cash-rounding fee with the goods, as the fee's own refund line
	// (computeRefundAmount), so only a fee line the store has numbered takes a share, and only of
	// what is still unrefunded on it.
	const roundingLine = React.useMemo(() => roundingFeeLine(orderData), [orderData]);
	const roundingFeeId = roundingLine?.id;
	const roundingFee = React.useMemo(
		() =>
			roundingFeeId
				? computeRemainingFeeTotal({
						feeId: roundingFeeId,
						total: String(roundingLine?.total),
						refunds: refundDetails,
						dp,
					})
				: undefined,
		[roundingFeeId, roundingLine, refundDetails, dp]
	);
	// What gift cards and store credit paid: off the order's total, never off its items' prices.
	const storedValue = React.useMemo(
		() =>
			storeHeldOf(orderStoredValue(orderData as { stored_value?: unknown }), dp)?.totalReduction,
		[orderData, dp]
	);

	const initialLineItems = React.useMemo(() => {
		const quantitiesUnknown = refundDetailsLoading || linesLocked;
		return (orderData.line_items || []).map((item) => ({
			id: item.id ?? 0,
			name: item.name || '',
			quantity: item.quantity ?? 0,
			remaining_quantity: quantitiesUnknown
				? 0
				: computeRemainingRefundQuantity({
						lineItemId: item.id ?? 0,
						quantity: item.quantity ?? 0,
						refunds: refundDetails,
					}),
			total: item.total || '0.00',
			total_tax: item.total_tax || '0.00',
			taxes: (item.taxes || []).map((tax) => ({
				id: tax.id ?? 0,
				total: tax.total || '0.00',
			})),
			refund_qty: 0,
		}));
	}, [orderData.line_items, refundDetails, refundDetailsLoading, linesLocked]);

	const form = useForm<RefundFormValues>({
		resolver: zodResolver(refundFormSchema as never) as never,
		defaultValues: {
			line_items: initialLineItems,
			custom_amount: '',
			reason: '',
			refund_destination: defaultDestination,
		},
	});

	// An effect because the form's line items are react-hook-form state that must follow the
	// refund history as it loads. While the history loads every remaining quantity is a 0
	// placeholder, and a reconnect restarts the load (useRestHttpClient returns a new client per
	// online status), so the entered quantities are kept and clamped only once the history has loaded.
	React.useEffect(() => {
		const currentLineItems = form.getValues('line_items') || [];
		form.reset(
			{
				...form.getValues(),
				line_items: initialLineItems.map((item, index) => {
					const enteredQty = currentLineItems[index]?.refund_qty ?? 0;
					return {
						...item,
						refund_qty: refundDetailsLoading
							? enteredQty
							: Math.min(enteredQty, item.remaining_quantity),
					};
				}),
			},
			{ keepDirty: true, keepTouched: true }
		);
	}, [form, initialLineItems, refundDetailsLoading]);

	React.useEffect(() => {
		// An original-method choice made before the unverified row arrived cannot stay.
		if (originalBlocked && form.getValues('refund_destination') === 'original_method') {
			form.setValue('refund_destination', 'cash');
			return;
		}

		if (form.getFieldState('refund_destination').isDirty) {
			return;
		}

		if (gatewaysError) {
			form.setValue('refund_destination', 'cash');
			return;
		}

		if (!gatewaysLoading) {
			form.setValue('refund_destination', defaultDestination);
		}
	}, [defaultDestination, form, gatewaysError, gatewaysLoading, originalBlocked]);

	const { fields } = useFieldArray({
		control: form.control,
		name: 'line_items',
	});

	// Floors computed, not measured (no hidden copy, no second layout), at this step's sizes and text
	// scale: em per char, rounded up, 0.85 a tracked caption letter, 0.65 a mixed-case name letter
	// (capitals and m/w run wider than figures), 0.6 a figure. An amount is widest at the whole
	// quantity; the keypad box is px-3, a 1px border and min-w-10.
	const [, body, , , , , , caption] =
		Object.values(SCALE_STEPS).find(([step]) => step === spacingUnit) ?? SCALE_STEPS.regular;
	const em = Math.min(fontScale || 1, MAX_FONT_SCALE);
	const span = (texts: string[], px: number) => Math.max(...texts.map((s) => s.length)) * px * em;
	const floor = (head: string, values: string[], box = 0, min = 0, perChar = 0.6) =>
		6 * spacingUnit +
		Math.max(span(head.split(' '), 0.85 * caption), span(values, perChar * body) + box, min);
	const nameWords = fields.flatMap((field) => field.name.split(/\s+/));
	const qtys = fields.map((field) => (linesLocked ? '–' : String(field.remaining_quantity)));
	const prices = fields.map((field) =>
		formatRefundUnitPrice({ ...field, totalTax: field.total_tax, displayTax, dp })
	);
	const amounts = fields.map((field) =>
		formatLineItemRefundWithTax(
			calculateLineItemRefund({ ...field, refundQty: field.quantity, dp }),
			dp
		)
	);
	const floors = {
		product: floor(t('common.product'), nameWords, 0, PRODUCT_MIN_UNITS * spacingUnit, 0.65),
		price: floor(t('common.price'), prices),
		qty: floor(t('pos_cart.qty_abbrev'), qtys),
		refundQty: floor(t('orders.refund_qty_short'), qtys, 6 * spacingUnit + 2, 10 * spacingUnit),
		refundAmount: floor(t('orders.refund_amount_short'), [...amounts, (0).toFixed(dp)]),
	};
	const column = (name: keyof typeof REFUND_COLUMNS, grows?: string) => ({
		className: grows ? `${REFUND_COLUMNS[name]} ${grows}` : REFUND_COLUMNS[name],
		style: { minWidth: floors[name] },
	});
	// The header row grows with its heads (h-9 let wrapped heads spill over the rows).
	const head = (name: keyof typeof REFUND_COLUMNS) => column(name, 'h-auto min-h-9 py-1');
	// A phone row's input and amount keep one width down the list: the keypad box, the widest amount.
	const qtyBox = Math.max(span(qtys, 0.6 * body) + 6 * spacingUnit + 2, 10 * spacingUnit);
	const amountBox = span([...amounts, (0).toFixed(dp)], 0.6 * body);
	// The refund quantity, as the table's cell and a phone row both hold it.
	const qtyInput = (index: number, labelledBy?: string) => (
		<FormField
			control={form.control}
			name={`line_items.${index}.refund_qty`}
			render={({ field: qtyField }) => (
				<FormAmountField
					kind={decimalQty ? 'quantity' : 'count'}
					live
					{...qtyField}
					disabled={linesLocked}
					aria-labelledby={labelledBy}
				/>
			)}
		/>
	);

	const watchedLineItems = useWatch({
		control: form.control,
		name: 'line_items',
	});
	const watchedCustomAmount = useWatch({
		control: form.control,
		name: 'custom_amount',
	});
	const refundDestination = useWatch({
		control: form.control,
		name: 'refund_destination',
	});
	const { lineItemRefunds, amount: refundTotal } = React.useMemo(
		() =>
			calculateLineItemRefunds(
				watchedLineItems.map((item) => ({
					quantity: item.quantity,
					total: item.total,
					taxes: item.taxes,
					refundQty: item.refund_qty,
					dp,
					id: item.id,
					remainingQuantity: item.remaining_quantity,
					refunds: refundDetails,
				})),
				{
					lineItems: watchedLineItems,
					customAmount: watchedCustomAmount || '',
					maxRefundable,
					roundingFee,
					storedValue,
					dp,
				}
			),
		[
			watchedLineItems,
			watchedCustomAmount,
			dp,
			refundDetails,
			maxRefundable,
			roundingFee,
			storedValue,
		]
	);

	// The notice promises the same amount, so show it only while the form holds what was refused;
	// the refundable balance can move the amount (the rounding share) under the same entries.
	const refusalNotice =
		providerRefusal !== null &&
		providerRefusal.customAmount === (watchedCustomAmount || '') &&
		providerRefusal.quantities === watchedLineItems.map((item) => item.refund_qty).join(',') &&
		providerRefusal.amount === refundTotal
			? providerRefusal.title
			: null;
	const refundTotalNum = parseFloat(refundTotal);
	const formattedRefundTotal = format(refundTotalNum);
	const isValid = !refundDetailsLoading && refundTotalNum > 0 && refundTotalNum <= maxRefundable;
	// The label reads the value that is submitted, so it cannot promise one destination and send another.
	const submitLabel =
		!isValid || awaitingGateway
			? t('orders.process_refund')
			: refundDestination === 'cash'
				? t('orders.submit_refund_cash', { amount: formattedRefundTotal })
				: refundDestination === 'manual'
					? t('orders.submit_refund_manual', { amount: formattedRefundTotal })
					: t('orders.submit_refund_original', { amount: formattedRefundTotal });

	const handleSubmit = React.useCallback(async () => {
		setProviderRefusal(null);
		// Gateways still loading: the destination is not known yet (it must not default
		// to cash and refund the wrong way), so nothing is submitted. A POS cash order
		// needs no gateway contract — its refund is always cash.
		if (loading || refundDetailsLoading || awaitingGateway) return;
		if (!orderData.id) return;
		// #163 follow-up ruling: the latch can fire while the confirm dialog sits
		// open, so re-read it here rather than trusting the rendered disabled state.
		if (blockIfDegraded('refund', { orderId: orderData.id })) {
			setConfirmOpen(false);
			return;
		}
		// The link can drop while the confirm dialog sits open: nothing is sent, the line below says why.
		if (!online) {
			setConfirmOpen(false);
			return;
		}
		// The amount can fall while the confirm sits open; a refund the form rejects is never sent.
		if (!isValid) {
			setConfirmOpen(false);
			return;
		}
		if (submitting.current) return;
		submitting.current = true;
		const valid = await form.trigger().catch((error: unknown) => {
			submitting.current = false;
			throw error;
		});
		if (!valid) {
			submitting.current = false;
			return;
		}
		setConfirmOpen(false);
		setLoading(true);
		const values = form.getValues();
		let freshRefundTotal = '';

		try {
			const fresh = calculateLineItemRefunds(
				values.line_items.map((item) => ({
					quantity: item.quantity,
					total: item.total,
					taxes: item.taxes,
					refundQty: item.refund_qty,
					dp,
					id: item.id,
					remainingQuantity: item.remaining_quantity,
					refunds: refundDetails,
				})),
				{
					lineItems: values.line_items,
					customAmount: values.custom_amount || '',
					maxRefundable,
					roundingFee,
					storedValue,
					dp,
				}
			);
			const freshLineItemRefunds = fresh.lineItemRefunds;
			freshRefundTotal = fresh.amount;

			const refundLineItems = values.line_items
				.map((item, index) => {
					const clampedQty = Math.min(Math.max(item.refund_qty, 0), item.remaining_quantity);
					if (clampedQty === 0) return null;
					const calc = freshLineItemRefunds[index];
					return {
						id: item.id,
						quantity: clampedQty,
						refund_total: calc.refund_total,
						refund_tax: calc.refund_tax,
					};
				})
				.filter(Boolean);
			// The rounding fee as its own line: the lines then add up to the amount in both directions.
			if (fresh.rounding !== null && roundingFeeId) {
				refundLineItems.push({
					id: roundingFeeId,
					quantity: 0,
					refund_total: fresh.rounding,
					refund_tax: [],
				});
			}

			await refundMutation({
				order,
				amount: freshRefundTotal,
				reason: values.reason || '',
				lineItems: refundLineItems as {
					id: number;
					quantity: number;
					refund_total: string;
					refund_tax: { id: number; refund_total: string }[];
				}[],
				refundDestination: values.refund_destination,
			});

			const shownTotal = format(parseFloat(freshRefundTotal));
			refundLogger.success(t('orders.refund_processed', { amount: shownTotal }), {
				showToast: true,
				context: {
					orderId: orderData.id,
					amount: freshRefundTotal,
					reason: values.reason || '',
				},
			});

			router.back();
		} catch (err: any) {
			// The mutation's own guard already surfaced the reason — don't stack a
			// generic "refund failed" toast on top of it.
			if (isStorageBlockedError(err)) return;

			const report = classifyRefundFailure(err, t);
			if (report.offerCash && values.refund_destination === 'original_method')
				setProviderRefusal({
					title: report.title,
					customAmount: values.custom_amount || '',
					quantities: values.line_items.map((item) => item.refund_qty).join(','),
					amount: freshRefundTotal,
				});
			const options = {
				showToast: true,
				toast: {
					title: report.title,
					...(report.text2 !== undefined && { text2: report.text2 }),
				},
				context: {
					orderId: orderData.id,
					status: err?.response?.status,
					error: getErrorMessage(err),
				},
			};
			if (report.code === undefined) {
				refundLogger.info('Refund not sent: WCPOS was in the background', options);
			} else {
				refundLogger[report.level === 'error' ? 'error' : 'warn']('Refund failed', {
					...options,
					code: report.code,
				});
			}
			if (report.refunded) router.back();
		} finally {
			submitting.current = false;
			setLoading(false);
		}
	}, [
		blockIfDegraded,
		online,
		isValid,
		loading,
		awaitingGateway,
		refundDetailsLoading,
		form,
		order,
		orderData.id,
		refundMutation,
		router,
		t,
		dp,
		format,
		maxRefundable,
		refundDetails,
		roundingFee,
		roundingFeeId,
		storedValue,
	]);
	const cashInstead = {
		label: t('orders.refund_as_cash_instead'),
		testID: 'refund-as-cash-instead',
		onPress: () => {
			form.setValue('refund_destination', 'cash', { shouldDirty: true });
			setProviderRefusal(null);
			setConfirmOpen(true);
		},
	};

	return (
		<Form {...form}>
			<DialogBody contentContainerClassName="gap-4">
				<MoneyList>
					<MoneyList.Row
						testID="refund-order-total"
						label={t('common.total')}
						amount={format(parseFloat(orderData.total || '0'))}
					/>
					{previousRefundTotal > 0 && (
						<MoneyList.Row
							testID="refund-previously-refunded"
							label={t('orders.previously_refunded')}
							amount={format(-previousRefundTotal)}
						/>
					)}
				</MoneyList>

				{linesLocked ? (
					<Notice
						tone="warning"
						testID="refund-history-missing"
						title={t('orders.refund_history_not_loaded')}
						actions={[
							{
								label: t('common.retry'),
								onPress: retry,
								testID: 'refund-history-retry',
								loading: refundDetailsLoading,
							},
						]}
					/>
				) : null}

				{isPhone ? (
					<View>
						{fields.map((field, index) => (
							<View
								key={field.id}
								testID="refund-line-row"
								className="border-border gap-1 border-b py-1.5"
							>
								<Text>{field.name}</Text>
								<View className="flex-row items-center gap-2">
									<Text
										testID="refund-line-price-qty"
										tabular
										className="text-muted-foreground min-w-0 flex-1"
									>
										{t('orders.refund_line_price_qty', { price: prices[index], qty: qtys[index] })}
									</Text>
									<View style={{ width: qtyBox }}>
										<Text nativeID={`refund-qty-label-${index}`} style={SR_ONLY}>
											{t('orders.refund_qty')}
										</Text>
										{qtyInput(index, `refund-qty-label-${index}`)}
									</View>
									<View className="items-end" style={{ minWidth: amountBox }}>
										<Text style={SR_ONLY}>{t('orders.refund_amount')}</Text>
										<Text testID="refund-line-amount" tabular numberOfLines={1}>
											{formatLineItemRefundWithTax(lineItemRefunds[index], dp)}
										</Text>
									</View>
								</View>
							</View>
						))}
					</View>
				) : (
					<Table>
						<TableHeader>
							<TableRow>
								<TableHead {...head('product')}>
									<Text>{t('common.product')}</Text>
								</TableHead>
								<TableHead {...head('price')}>
									<Text>{t('common.price')}</Text>
								</TableHead>
								<TableHead {...head('qty')}>
									<Text>{t('pos_cart.qty_abbrev')}</Text>
								</TableHead>
								<TableHead {...head('refundQty')} accessibilityLabel={t('orders.refund_qty')}>
									<Text>{t('orders.refund_qty_short')}</Text>
								</TableHead>
								<TableHead {...head('refundAmount')} accessibilityLabel={t('orders.refund_amount')}>
									<Text>{t('orders.refund_amount_short')}</Text>
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{fields.map((field, index) => {
								const itemRefund = lineItemRefunds[index];
								const itemRefundWithTax = formatLineItemRefundWithTax(itemRefund, dp);

								return (
									<TableRow key={field.id}>
										<TableCell {...column('product')}>
											<Text numberOfLines={2}>{field.name}</Text>
										</TableCell>
										<TableCell {...column('price')}>
											<Text>{prices[index]}</Text>
										</TableCell>
										<TableCell {...column('qty')}>
											<Text>{linesLocked ? '–' : field.remaining_quantity}</Text>
										</TableCell>
										<TableCell {...column('refundQty')}>{qtyInput(index)}</TableCell>
										<TableCell {...column('refundAmount')}>
											<Text>{itemRefundWithTax}</Text>
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
				)}

				<FormField
					control={form.control}
					name="custom_amount"
					render={({ field }) => (
						<FormAmountField
							kind="money"
							live
							// Typed to the places it is validated to, which need not be the store's.
							places={dp}
							label={t('orders.custom_refund_amount')}
							testID="refund-custom-amount"
							placeholder={(0).toFixed(dp)}
							{...field}
						/>
					)}
				/>

				<FormField
					control={form.control}
					name="reason"
					render={({ field }) => (
						<FormTextarea
							label={t('orders.refund_reason')}
							placeholder={t('orders.refund_reason_placeholder')}
							{...field}
						/>
					)}
				/>

				{refusalNotice !== null && (
					<Notice
						tone="warning"
						testID="refund-provider-refused"
						title={refusalNotice}
						description={t('orders.refund_provider_refused_check')}
						actions={[cashInstead]}
					/>
				)}
				{!isPosCash ? (
					<VStack space="sm">
						<Text>{t('orders.refund_destination')}</Text>
						<SegmentedControl
							value={refundDestination}
							onValueChange={(next) =>
								form.setValue('refund_destination', next as RefundDestination, {
									shouldDirty: true,
								})
							}
							segments={[
								{
									value: 'original_method',
									label: t('orders.refund_to_original_method', {
										gateway: orderData.payment_method_title || orderData.payment_method || '',
									}),
									disabled: !originalEnabled,
									testID: 'refund-destination-original_method',
								},
								{
									value: 'cash',
									label: t('orders.refund_to_cash'),
									testID: 'refund-destination-cash',
								},
								{
									value: 'manual',
									label: t('orders.refund_record_only'),
									testID: 'refund-destination-manual',
								},
							]}
						/>
						{originalEnabled ? null : (
							<Text variant="help">{t('orders.original_method_refund_unavailable')}</Text>
						)}
						{refundDestination === 'manual' && (
							<Text variant="help" testID="refund-destination-manual-help">
								{t('orders.refund_manual_help')}
							</Text>
						)}
					</VStack>
				) : null}

				{gatewaysError && !isPosCash && online ? (
					<Text className="text-muted-foreground">
						{t('orders.original_method_refund_lookup_failed')}
					</Text>
				) : null}

				<MoneyList.Total label={t('orders.refund_total')} amount={formattedRefundTotal} />
			</DialogBody>
			{online ? null : (
				<VStack className="px-4 pb-2">
					<Text testID="refund-offline-reason" variant="help">
						{t('orders.refund_needs_connection')}
					</Text>
				</VStack>
			)}
			<DialogFooter
				close
				intent={{
					label: submitLabel,
					testID: 'process-refund-button',
					disabled: !isValid || storageDegraded || awaitingGateway || !online,
					onPress: () => setConfirmOpen(true),
					loading: loading || awaitingGateway,
				}}
			/>

			<AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>{t('orders.confirm_refund')}</AlertDialogTitle>
						<AlertDialogDescription>
							{t('orders.confirm_refund_description', {
								amount: formattedRefundTotal,
								number: orderData.id,
							})}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter
						confirm={{
							destructive: true,
							label: t('orders.process_refund'),
							testID: 'confirm-process-refund-button',
							onPress: () => void handleSubmit(),
							disabled: loading || storageDegraded || awaitingGateway || !isValid,
						}}
					/>
				</AlertDialogContent>
			</AlertDialog>
		</Form>
	);
}

/**
 * Deliberately NOT @wcpos/order-math's `refundValue`: this form needs the SIGNED
 * display string (embedded orderData.refunds[] rows carry negative totals; full refund
 * documents carry positive amounts), and it prefers `total` because that is the
 * signed spelling when both exist. `refundValue` is the positive-magnitude rule
 * for sums and deductions — converting this site would flip the sign in the
 * refund modal. Owner-ruled 2026-08-19 (post-review audit follow-up).
 */
function normalizeRefundDetails(refunds: RefundDetail[]): RefundDetail[] {
	return refunds.map((refund) => {
		const total = refund.total ?? refund.amount;
		return {
			...refund,
			total: total == null ? '0' : String(total),
		};
	});
}
