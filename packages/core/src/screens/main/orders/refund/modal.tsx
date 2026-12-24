import * as React from 'react';

import { ObservableResource, useObservableSuspense } from 'observable-hooks';

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@wcpos/components/dialog';
import { Text } from '@wcpos/components/text';
import { type EngineRecord, useRecordField } from '@wcpos/query';

import { RefundOrderForm } from './form';
import { useT } from '../../../../contexts/translations';
import { useUserCapabilities } from '../../hooks/use-user-capabilities';

interface Props {
	resource: ObservableResource<EngineRecord<'orders'> | null>;
}

export function RefundOrderModal({ resource }: Props) {
	const order = useObservableSuspense(resource);
	const t = useT();
	const orderNumber = useRecordField(order, (record) => record.payload.number || record.payload.id);
	const { caps } = useUserCapabilities();

	// A deep link without refund_woocommerce_pos_sales shows no form (contract §3).
	if (!order || !caps.canRefundSales) {
		return (
			<Dialog route>
				<DialogContent side="right" size="xl">
					<DialogHeader>
						<DialogTitle>
							<Text>{t('common.no_order_found')}</Text>
						</DialogTitle>
					</DialogHeader>
				</DialogContent>
			</Dialog>
		);
	}

	return (
		<Dialog route>
			<DialogContent side="right" size="xl">
				<DialogHeader>
					<DialogTitle>
						<Text>{t('orders.refund_order', { number: orderNumber || '' })}</Text>
					</DialogTitle>
				</DialogHeader>
				<RefundOrderForm order={order} />
			</DialogContent>
		</Dialog>
	);
}
