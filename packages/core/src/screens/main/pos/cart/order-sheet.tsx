import * as React from 'react';

import { useRouter } from 'expo-router';

import { Dialog, DialogFooter, type FooterButton } from '@wcpos/components/dialog';
import { useRecordField } from '@wcpos/query';

import { useT } from '../../../../contexts/translations';
import { RecordDialog } from '../../components/record-dialog';
import { usePanelSide } from '../contexts/overlay-side';
import { EditOrderMeta } from './buttons/edit-order-meta';
import { useSyncOrder } from '../../hooks/use-sync-order';
import { useUserCapabilities } from '../../hooks/use-user-capabilities';
import { useCurrentOrder } from '../contexts/current-order';
import { useVoidOrder } from '../hooks/use-void-order';

import type { CurrentOrderRecord } from '../contexts/current-order';

export function OrderSheet({
	open,
	onOpenChange,
	order,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	order: CurrentOrderRecord;
}) {
	const side = usePanelSide('cart');
	const t = useT();
	// The form's pending autosave, awaited before Sync order pushes (a debounced note write
	// still in flight would otherwise be pushed as the value before it).
	const flushRef = React.useRef<(() => Promise<boolean>) | null>(null);
	const payload = useRecordField(order, (record) => record.payload);
	const [unsent, setUnsent] = React.useState(false);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<RecordDialog
				side={side}
				title={t('pos_cart.order_details')}
				record={order}
				form={(record) => (
					<EditOrderMeta order={record} flushRef={flushRef} onUnsentChange={setUnsent} />
				)}
				payload={payload}
				footer={
					<OrderSheetFooter
						order={order}
						flushRef={flushRef}
						onOpenChange={onOpenChange}
						unsent={unsent}
					/>
				}
				testID="order-meta-dialog"
			/>
		</Dialog>
	);
}

function OrderSheetFooter({
	order,
	flushRef,
	onOpenChange,
	unsent,
}: {
	order: CurrentOrderRecord;
	flushRef: React.RefObject<(() => Promise<boolean>) | null>;
	onOpenChange: (open: boolean) => void;
	/** A hand-over change not yet sent: its Send is the primary, so Save to store follows Print. */
	unsent: boolean;
}) {
	const t = useT();
	const router = useRouter();
	const { currentOrderRecord } = useCurrentOrder();
	const { sync, loading, disabled } = useSyncOrder(
		currentOrderRecord,
		() => flushRef.current?.() ?? Promise.resolve(true)
	);
	/** The cart column registers the void surface; this hook registers nothing (roadmap#428, PR 1b). */
	const { voidOrder, storageDegraded } = useVoidOrder({ onBeforeVoid: () => onOpenChange(false) });
	const print: FooterButton = {
		label: t('common.print'),
		icon: 'print',
		testID: 'order-print-button',
		onPress: () => {
			onOpenChange(false);
			router.push({
				pathname: '/(app)/(drawer)/(pos)/(modals)/cart/receipt/[orderId]',
				params: { orderId: order.uuid },
			});
		},
	};
	const save: FooterButton = {
		label: t('pos_cart.sync_order'),
		testID: 'save-to-server-button',
		onPress: () => void sync(),
		loading,
		disabled,
	};
	// Without void_woocommerce_pos_sales the Void button is gone (contract §3).
	const { caps } = useUserCapabilities();
	return (
		<DialogFooter
			destructive={
				caps.canVoidSales
					? {
							label: t('pos_cart.void'),
							testID: 'void-button',
							onPress: () => void voidOrder(),
							disabled: storageDegraded,
						}
					: undefined
			}
			secondary={unsent ? [print, save] : print}
			intent={unsent ? null : save}
		/>
	);
}
