import * as React from 'react';
import { ScrollView } from 'react-native';

import {
	AlertDialog,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from '@wcpos/components/alert-dialog';
import { Text } from '@wcpos/components/text';
import type { ReleaseItem } from '@wcpos/query/register-session';

import { useT } from '../../../../contexts/translations';
import { useCurrencyFormat } from '../../hooks/use-currency-format';

export function ReleaseClosureDialog({
	id,
	n,
	items,
	releaseClosure,
	onClose,
}: {
	id: string;
	n: number;
	items: ReleaseItem[];
	releaseClosure: (id: string, items: ReleaseItem[]) => Promise<void>;
	onClose: () => void;
}) {
	const t = useT();
	const { format } = useCurrencyFormat();
	const [busy, setBusy] = React.useState(false);
	return (
		<AlertDialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
		>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>{t('register.release_closure_title', { n })}</AlertDialogTitle>
					<AlertDialogDescription>{t('register.release_closure_body')}</AlertDialogDescription>
				</AlertDialogHeader>
				<ScrollView className="shrink px-4" contentContainerClassName="gap-2">
					{items.map((item) => {
						if (item.amount === null) {
							const order = item.order_number;
							return (
								<Text key={item.command_id} tabular>
									{item.counted
										? t('register.release_payment_counted_no_amount', { order })
										: item.kind === 'change'
											? t('register.release_change_left_out_no_amount', { order })
											: t('register.release_payment_left_out_no_amount', { order })}
								</Text>
							);
						}
						const values = { order: item.order_number, amount: format(Number(item.amount)) };
						return (
							<Text key={item.command_id} tabular>
								{item.counted
									? t('register.release_payment_counted', values)
									: item.kind === 'change'
										? t('register.release_change_left_out', values)
										: t('register.release_payment_left_out', values)}
							</Text>
						);
					})}
				</ScrollView>
				<AlertDialogFooter
					cancel={false}
					secondary={{
						label: t('register.release_keep_waiting'),
						testID: 'release-closure-cancel',
						disabled: busy,
						onPress: onClose,
					}}
					confirm={{
						label: t('register.release_closure', { n }),
						testID: 'release-closure-confirm',
						destructive: true,
						disabled: busy,
						onPress: () => {
							setBusy(true);
							void releaseClosure(id, items).finally(onClose);
						},
					}}
				/>
			</AlertDialogContent>
		</AlertDialog>
	);
}
