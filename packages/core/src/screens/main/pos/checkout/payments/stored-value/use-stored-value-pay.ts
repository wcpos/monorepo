import * as React from 'react';

import { v4 as uuidv4 } from 'uuid';

import { type PaymentRow, takenLegs } from '@wcpos/order-math';
import { storedValueRevision } from '@wcpos/query';
import { refreshOrderRecord } from '@wcpos/query/record-readers';
import {
	dropStoredValueSale,
	forgetReturnedStoredValueLines,
	markStoredValueConfirmed,
	observeStoredValueSales,
	readReturnedStoredValueLines,
	readStoredValueSales,
	recordStoredValueSent,
	type StoredValueSale,
} from '@wcpos/query/store-local';
import { getLogger } from '@wcpos/utils/logger';

import { useT } from '../../../../../../contexts/translations';
import {
	postStoredValueConfirm,
	replayStoredValueConfirm,
	type StoredValueConfirmOutcome,
} from './confirm';
import { markStoredValuePaying, orderStoredValue } from './order-stored-value';
import { storedValueOfflineText, storedValueRefusalText } from './refusal';
import { returnStoredValueSale } from './return-sale';

import type { StoredValueContract } from '../../../../hooks/use-pos-contract';
import type { StoredValueQuote } from './quote';

type Quote = Extract<StoredValueQuote, { kind: 'quoted' }>;
type Refresh = Awaited<ReturnType<typeof refreshOrderRecord>>;
export function useStoredValuePay(input: {
	contract: StoredValueContract | null;
	runtime: Parameters<typeof storedValueRevision>[0];
	storeDB: Parameters<typeof readStoredValueSales>[0];
	http: Parameters<typeof postStoredValueConfirm>[0];
	order: { uuid: string };
	latestPayload: () => Record<string, unknown>;
	orderId: number | null;
	online: boolean;
	zeroBalance: boolean;
	rows: readonly PaymentRow[];
	hasLiveLeg: boolean;
	quote: Quote | null;
	requote: () => Promise<Quote | null>;
	onRefusal: (sentence: string) => void;
	onConfirmed: (remaining: string, refresh: Refresh) => Promise<void>;
}) {
	const {
		contract,
		runtime,
		storeDB,
		http,
		order: { uuid },
		orderId,
		online,
		onRefusal,
	} = input;
	const t = useT();
	const removing = React.useRef(false);
	const [sales, setSales] = React.useState<StoredValueSale[]>([]);
	React.useEffect(() => {
		if (!contract) return;
		const subscription = observeStoredValueSales(storeDB, uuid).subscribe((entries) =>
			setSales([...entries])
		);
		return () => subscription.unsubscribe();
	}, [contract, storeDB, uuid]);
	const sent = async () =>
		(await readStoredValueSales(storeDB, uuid)).filter((sale) => sale.state === 'sent');
	const drop = (key: string) => dropStoredValueSale(storeDB, uuid, key);
	const settle = async ({ dropNotFound }: { dropNotFound: boolean }) => {
		for (const {
			saleId,
			body: { confirm_key: key },
		} of await sent()) {
			if (!online) return false;
			const answer = await replayStoredValueConfirm(http, saleId, key);
			if (answer.kind === 'confirmed')
				await markStoredValueConfirmed(storeDB, uuid, key, {
					lineId: answer.lineId,
					amount: answer.amount,
				});
			if (
				answer.kind === 'refused' ||
				answer.kind === 'cancelled' ||
				(dropNotFound && answer.kind === 'not_found')
			)
				await drop(key);
		}
		return !(await sent()).length;
	};
	const replayed = React.useRef<string | null>(null);
	React.useEffect(() => {
		if (!contract || !online || replayed.current === uuid) return;
		replayed.current = uuid;
		void settle({ dropNotFound: input.zeroBalance });
	});
	if (!contract) return null;
	async function ready() {
		const returned = await readReturnedStoredValueLines(storeDB, uuid);
		const carried = () => orderStoredValue(input.latestPayload()).map((line) => line.line_id);
		let lines = returned.length ? carried() : [];
		if (online && orderId !== null && returned.some((id) => lines.includes(id))) {
			try {
				await refreshOrderRecord(runtime.engine, orderId);
			} catch (error) {
				const logger = getLogger(['wcpos', 'pos', 'stored-value']);
				logger.warn('Unconfirmed order refresh failed', { context: { error } });
			}
			lines = carried();
		}
		const absent = returned.filter((id) => !lines.includes(id));
		await forgetReturnedStoredValueLines(storeDB, uuid, absent);
		if (absent.length !== returned.length) return false;
		const entries = await readStoredValueSales(storeDB, uuid);
		if (!entries.some(({ state }) => state === 'sent' || state === 'confirmed')) return true;
		// An unconfirm with no answer may have returned the balance: nothing is paid against it.
		if (entries.some((sale) => sale.unconfirming)) return false;
		if (!(await settle({ dropNotFound: true }))) return false;
		const confirmed = (await readStoredValueSales(storeDB, uuid)).filter(
			(sale) => sale.state === 'confirmed'
		);
		const reflected = () => {
			const lines = orderStoredValue(input.latestPayload());
			return confirmed.every(({ lineId }) => lines.some((line) => line.line_id === lineId));
		};
		if (reflected()) return true;
		if (!online || orderId === null) return false;
		try {
			await refreshOrderRecord(runtime.engine, orderId);
		} catch (error) {
			getLogger(['wcpos', 'pos', 'stored-value']).warn('Confirmed order refresh failed', {
				context: { error },
			});
		}
		return reflected();
	}
	const checking = () => onRefusal(t('pos_checkout.stored_value_still_checking'));
	async function finish(key: string, answer: StoredValueConfirmOutcome) {
		if (answer.kind === 'confirmed' && orderId !== null) {
			await markStoredValueConfirmed(storeDB, uuid, key, {
				lineId: answer.lineId,
				amount: answer.amount,
			});
			let refresh: Refresh = 'failed';
			try {
				refresh = await refreshOrderRecord(runtime.engine, orderId);
			} catch (error) {
				getLogger(['wcpos', 'pos', 'stored-value']).warn('Confirmed order refresh failed', {
					context: { error },
				});
			}
			await input.onConfirmed(answer.remaining, refresh);
		} else if (answer.kind === 'refused' || answer.kind === 'order_changed') {
			await drop(key);
			onRefusal(
				storedValueRefusalText(answer.kind === 'refused' ? answer : { code: 'order_changed' }, t)
			);
		} else checking();
	}
	async function returnSale(confirmKey: string) {
		if (removing.current) return;
		if (!online) return onRefusal(storedValueOfflineText(t));
		if (input.hasLiveLeg || takenLegs(input.rows).length)
			return onRefusal(storedValueRefusalText({ code: 'tender_taken' }, t));
		removing.current = true;
		try {
			const sale = (await readStoredValueSales(storeDB, uuid)).find(
				(entry) => entry.body.confirm_key === confirmKey
			);
			if (!sale) return;
			const answer = await returnStoredValueSale(http, storeDB, sale);
			if (answer.kind !== 'returned')
				return onRefusal(
					storedValueRefusalText(
						{ code: answer.kind === 'refused' ? answer.code : 'host_error' },
						t
					)
				);
			if (orderId !== null) {
				try {
					await refreshOrderRecord(runtime.engine, orderId);
				} catch (error) {
					getLogger(['wcpos', 'pos', 'stored-value']).warn('Unconfirmed order refresh failed', {
						context: { error },
					});
				}
			}
		} finally {
			removing.current = false;
		}
	}
	async function pay() {
		if (!online) return onRefusal(storedValueOfflineText(t));
		if (orderId === null) return onRefusal(t('pos_checkout.order_not_on_store_yet'));
		for (const { saleId, body } of await sent()) {
			const key = body.confirm_key;
			const answer = await replayStoredValueConfirm(http, saleId, key);
			if (answer.kind === 'not_found')
				return finish(key, await postStoredValueConfirm(http, saleId, body));
			if (answer.kind === 'confirmed') return finish(key, answer);
			if (answer.kind !== 'cancelled' && answer.kind !== 'refused') return checking();
			await drop(key);
		}
		if (input.hasLiveLeg || takenLegs(input.rows).length)
			return onRefusal(storedValueRefusalText({ code: 'tender_taken' }, t));
		let quote = input.quote;
		if (!quote) return;
		const key = uuidv4();
		let answer: StoredValueConfirmOutcome | null = { kind: 'order_changed' };
		for (let attempt = 0; attempt < 2; attempt++) {
			if (attempt) quote = await input.requote();
			if (!quote) break;
			const release = markStoredValuePaying(uuid);
			try {
				const revision = await storedValueRevision(runtime, storeDB, uuid, orderId);
				if (!revision) {
					answer = null;
					break;
				}
				if (Number(revision.total) !== Number(quote.amountDue)) continue;
				const { saleId, applied, extension, code, display, balanceAfter } = quote;
				const body: StoredValueSale['body'] = {
					confirm_key: key,
					order_id: orderId,
					draft_rev: revision.revision,
					redeem: applied,
					instrument: { extension, code, identifier_type: 'code', mode: 'follow' },
				};
				await recordStoredValueSent(storeDB, {
					orderUuid: uuid,
					saleId,
					body,
					display,
					balanceAfter,
				});
				answer = await postStoredValueConfirm(http, saleId, body);
				if (answer.kind !== 'order_changed') break;
			} finally {
				release();
			}
		}
		return answer ? finish(key, answer) : checking();
	}
	return {
		sales,
		returnSale,
		settle,
		ready,
		pay,
		get canPay() {
			return Boolean(input.quote) || sales.some((sale) => sale.state === 'sent');
		},
	};
}
