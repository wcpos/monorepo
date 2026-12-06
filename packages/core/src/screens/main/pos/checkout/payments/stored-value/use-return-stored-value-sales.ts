import * as React from 'react';

import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import { useQueryRuntime } from '@wcpos/query';

import { useStoreSession } from '../../../../../../contexts/app-state';
import { useT } from '../../../../../../contexts/translations';
import { useStoredValueContract } from '../../../../hooks/use-pos-contract';
import { useRestHttpClient } from '../../../../hooks/use-rest-http-client';
import { returnStoredValueSales } from './return-sale';

export function withoutReturnedLines(
	payload: Record<string, unknown>,
	lineIds: readonly string[]
): Record<string, unknown> {
	if (!lineIds.length) return payload;
	const restored = { ...payload };
	if (Array.isArray(payload.coupon_lines)) {
		restored.coupon_lines = payload.coupon_lines.filter(
			(entry) => !lineIds.includes(String(entry.id))
		);
	}
	if (Array.isArray(payload.stored_value)) {
		const kept = payload.stored_value.filter((entry) => !lineIds.includes(String(entry?.line_id)));
		if (kept.length) restored.stored_value = kept;
		else delete restored.stored_value;
	}
	return restored;
}

export function useReturnStoredValueSales() {
	const enabled = useStoredValueContract() !== null;
	const { storeDB } = useStoreSession();
	const http = useRestHttpClient();
	const { engine } = useQueryRuntime();
	const online = useOnlineStatus().status === 'online-website-available';
	const t = useT();
	return React.useCallback(
		(orderUuid: string, orderId: number | null) =>
			returnStoredValueSales({ enabled, storeDB, http, engine, online, t, orderUuid, orderId }),
		[enabled, storeDB, http, engine, online, t]
	);
}
