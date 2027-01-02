import { v4 as uuidv4 } from 'uuid';

import {
	calculateCartLine,
	type CartConfig,
	fromMinor,
	type PaymentRounding,
	toMinor,
} from '@wcpos/order-math';
import { POS_META_KEYS, wooMetaCarrier } from '@wcpos/sync-core';
import type { EngineRecord } from '@wcpos/query';
import type { PayloadChanges } from '@wcpos/query/mutations';
import type { StoreLocalDatabase } from '@wcpos/query/store-local';

import { sweepDeadRounding } from './rounding-sweep';

import type { useT } from '../../../../../contexts/translations';

type OrderPayload = EngineRecord<'orders'>['payload'];
type FeeLines = NonNullable<OrderPayload['fee_lines']>;

// A fee edit moves the stored total by the fee money alone (the rounding fee has no tax) and
// recomputes nothing: the store may own the order's money (ADR 0032).
const feeMinor = (fees: FeeLines, dp: number) =>
	fees.reduce(
		(sum, fee) =>
			fee.name == null ? sum : sum + toMinor(fee.total, dp) + toMinor(fee.total_tax, dp),
		0
	);
function withFees(latest: OrderPayload, dp: number, edit: (fees: FeeLines) => FeeLines) {
	const fees = latest.fee_lines ?? [];
	const fee_lines = edit(fees);
	const totalMinor = toMinor(latest.total, dp) + feeMinor(fee_lines, dp) - feeMinor(fees, dp);
	return { fee_lines, total: fromMinor(totalMinor, dp) };
}

/**
 * The press's rounding fee (#66, #84). It lands before the leg, so the writer's total, the
 * provenance push and the store's ledger all see the rounded due; it names the row it rounds.
 */
export function roundingFee(press: {
	storeDB: StoreLocalDatabase;
	/** The order the leg records on: the slot's, else the hook's. */
	target: { uuid: string; payload: OrderPayload; getLatest: () => { payload: OrderPayload } };
	dp: number;
	roundingMinor: number;
	rounding: PaymentRounding | undefined;
	cartConfig: CartConfig;
	t: ReturnType<typeof useT>;
	/** Writes fee changes, resolved on `target` as it is at the write; falsy is a failed write. */
	write: (resolve: PayloadChanges, options?: { explicit: true }) => Promise<unknown>;
}) {
	const { storeDB, target, dp, roundingMinor } = press;
	const fee = (latest: OrderPayload, paymentRef: string | null) =>
		withFees(latest, dp, (fees) => {
			const posData = {
				amount: fromMinor(roundingMinor, dp),
				percent: false,
				prices_include_tax: false,
				rounding: { ...press.rounding, payment_ref: paymentRef },
			};
			const line = wooMetaCarrier.ensureLineUuid(
				{
					name: press.t('pos_checkout.rounding'),
					tax_class: '',
					tax_status: 'none',
					meta_data: [{ key: POS_META_KEYS.posData, value: posData }],
				},
				uuidv4
			);
			const added = calculateCartLine(
				{ kind: 'fee', line, cartLineItems: latest.line_items ?? [] },
				press.cartConfig
			);
			return [...fees, added.line] as FeeLines;
		});
	const patch = async (resolve: PayloadChanges, options?: { explicit: true }) => {
		if (!(await press.write(resolve, options))) throw new Error('rounding_fee_failed');
	};
	return {
		/** A zero-balance close's changes: its fee (a null ref, which stays) rides the close's write. */
		closeChanges: (latest: OrderPayload) => (roundingMinor !== 0 ? fee(latest, null) : {}),
		/** A manual leg: the fee lands before `send`, and comes back off if the leg did not land. */
		async record<O extends { kind: string }>(
			paymentId: string | undefined,
			send: () => Promise<O>
		): Promise<O> {
			// The id is also minted for picked units; only a rounded leg carries a fee.
			if (roundingMinor !== 0 && paymentId)
				await patch((now) => fee(now as OrderPayload, paymentId));
			// A leg that did not land takes its rounding with it: the next tender may be a card.
			const unround = () => sweepDeadRounding(storeDB, target, dp, patch);
			const outcome = await send().catch(async (error: unknown) => {
				// A thrown refusal of a replay takes back its row's fee, as a returned one does.
				await unround().catch(() => undefined);
				throw error;
			});
			// An unanswered record keeps its rounding: the journal re-sends it at the rounded amount.
			// A refused replay takes back the fee its own row carried (Codex 4343139031 on #2832).
			if (outcome.kind !== 'recorded' && outcome.kind !== 'unknown') await unround();
			return outcome;
		},
	};
}
