import * as React from 'react';

import type { PaymentMethodDescriptor } from '@wcpos/order-math';

import { useT } from '../../../../../../contexts/translations';
import { useStoredValueContract } from '../../../../hooks/use-pos-contract';
import { STORED_VALUE_METHOD_ID } from './method-id';

export { STORED_VALUE_METHOD_ID } from './method-id';

export function storedValueMethod(title: string): PaymentMethodDescriptor {
	return {
		schema: 1,
		id: STORED_VALUE_METHOD_ID,
		title,
		kind: 'stored_value',
		pos_enabled: true,
		order: Number.MAX_SAFE_INTEGER,
		capture: { mode: 'stored_value', provider: null, hardware: null, webview_available: false },
		capabilities: {
			amount: { partial: true },
			change: false,
			refunds: { via: 'none', partial: false },
			tips: 'none',
			offline: 'none',
			void: false,
		},
		// order_status is unused: the till's stored-value tile never completes a sale itself.
		defaults: { order_status: 'processing', rounding: null, open_drawer: false },
		provider_data: {},
	};
}

export function useWithStoredValue(
	methods: readonly PaymentMethodDescriptor[],
	byId: ReadonlyMap<string, PaymentMethodDescriptor>
) {
	const contract = useStoredValueContract();
	const t = useT();
	return React.useMemo(() => {
		if (!contract || byId.has(STORED_VALUE_METHOD_ID)) return { methods, byId, contract };
		const tile = storedValueMethod(t('pos_checkout.stored_value_title'));
		return { methods: [...methods, tile], byId: new Map(byId).set(tile.id, tile), contract };
	}, [methods, byId, contract, t]);
}
