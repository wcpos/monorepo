import * as React from 'react';

import { firstValueFrom } from 'rxjs';

import type { observeStoredValueSales } from '@wcpos/query/store-local';

import { useT } from '../../../../../../contexts/translations';
import { quoteStoredValue, type StoredValueQuote } from './quote';
import { storedValueOfflineText, storedValueRefusalText } from './refusal';

import type { StoredValueContract } from '../../../../hooks/use-pos-contract';

export interface StoredValueEntryState {
	code: string;
	checking: boolean;
	quote: Extract<StoredValueQuote, { kind: 'quoted' }> | null;
	refusal: string | null;
}

const empty: StoredValueEntryState = { code: '', checking: false, quote: null, refusal: null };

export function useStoredValue({
	contract,
	selected,
	orderUuid,
	observeSales,
	orderId,
	online,
	http,
	onQuoted,
}: {
	contract: StoredValueContract | null;
	selected: boolean;
	orderUuid: string;
	observeSales: () => ReturnType<typeof observeStoredValueSales>;
	orderId: number | null;
	online: boolean;
	http: Parameters<typeof quoteStoredValue>[0];
	onQuoted: (applied: string | null) => void;
}) {
	const t = useT();
	const [state, setState] = React.useState(empty);
	const saleId = contract && selected ? `${orderUuid}:sv` : null;
	const [previousSale, setPreviousSale] = React.useState(saleId);
	const request = React.useRef<symbol | null>(null);
	if (previousSale !== saleId) {
		setPreviousSale(saleId);
		setState(empty);
	}
	React.useLayoutEffect(
		() => () => {
			request.current = null;
		},
		[saleId]
	);
	if (!contract || !saleId) return null;
	function setCode(code: string) {
		request.current = null;
		setState({ ...empty, code });
		onQuoted(null);
	}
	async function check() {
		const code = state.code.trim();
		if (!code || state.checking || !contract || !saleId) return null;
		if (!online || orderId === null) {
			const refusal = !online
				? storedValueOfflineText(t)
				: t('pos_checkout.order_not_on_store_yet');
			setState({ ...state, quote: null, refusal });
			onQuoted(null);
			return null;
		}
		const current = Symbol();
		request.current = current;
		setState({ ...state, checking: true });
		const sales = await firstValueFrom(observeSales());
		if (current !== request.current) return null;
		// An index no sale on the order holds: after a Remove the count would repeat a live one (#4067).
		const used = sales.map(({ saleId: id }) => Number(id.slice(saleId.length + 1)));
		const answer = await quoteStoredValue(http, {
			saleId: `${saleId}:${Math.max(-1, ...used.filter(Number.isInteger)) + 1}`,
			orderId,
			code,
			extensions: contract.extensions,
		});
		if (current !== request.current) return null;
		const quote = answer.kind === 'quoted' ? answer : null;
		const refusal = answer.kind === 'refused' ? storedValueRefusalText(answer, t) : null;
		setState({ ...state, checking: false, quote, refusal });
		onQuoted(quote?.applied ?? null);
		return quote;
	}
	return { ...state, setCode, check, clear: () => setCode('') };
}
