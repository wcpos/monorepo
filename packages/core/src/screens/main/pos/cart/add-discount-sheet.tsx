import * as React from 'react';
import { View } from 'react-native';

import { DialogHeader, DialogTitle } from '@wcpos/components/dialog';
import { ErrorBoundary } from '@wcpos/components/error-boundary';
import { SegmentedControl } from '@wcpos/components/segmented-control';

import { AddCoupon } from './add-coupon';
import { AddDiscount } from './add-discount';
import { useT } from '../../../../contexts/translations';
import { useUserCapabilities } from '../../hooks/use-user-capabilities';

export function AddDiscountSheet({ onNewCoupon }: { onNewCoupon: () => void }) {
	const t = useT();
	const { caps } = useUserCapabilities();
	const [chosenKind, setKind] = React.useState<'quick' | 'coupon'>('quick');
	// With one of the two capabilities the sheet is that pane alone, with no kind switch (§3).
	const showKind = caps.canApplyDiscounts && caps.canApplyCoupons;
	const kind = showKind ? chosenKind : caps.canApplyDiscounts ? 'quick' : 'coupon';

	return (
		<>
			<DialogHeader>
				<DialogTitle>{t('pos_cart.add_discount')}</DialogTitle>
			</DialogHeader>
			{showKind && (
				<View className="px-4">
					<SegmentedControl
						testID="add-discount-kind"
						value={kind}
						onValueChange={(value) => setKind(value as 'quick' | 'coupon')}
						segments={[
							{
								value: 'quick',
								label: t('pos_cart.quick_discount'),
								testID: 'add-discount-kind-quick',
							},
							{ value: 'coupon', label: t('common.coupon'), testID: 'add-discount-kind-coupon' },
						]}
					/>
				</View>
			)}
			<ErrorBoundary>
				{kind === 'quick' ? <AddDiscount /> : <AddCoupon onNewCoupon={onNewCoupon} />}
			</ErrorBoundary>
		</>
	);
}
