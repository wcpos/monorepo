import * as React from 'react';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'expo-router';
import { useForm } from 'react-hook-form';
import * as z from 'zod';

import { ErrorBoundary } from '@wcpos/components/error-boundary';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@wcpos/components/dialog';
import { Text } from '@wcpos/components/text';

import { useT } from '../../../contexts/translations';
import { CouponForm, couponFormSchema } from '../components/coupon/coupon-form';
import { couponFormErrors } from '../components/coupon/coupon-schema';
import { useCouponRecord } from './commands/use-coupon-record';
import { useUserCapabilities } from '../hooks/use-user-capabilities';

export function AddCouponScreen() {
	const { createCoupon } = useCouponRecord();
	const t = useT();
	const [loading, setLoading] = React.useState(false);
	const router = useRouter();
	const { caps } = useUserCapabilities();

	const form = useForm<z.infer<typeof couponFormSchema>>({
		resolver: zodResolver(
			couponFormSchema as never,
			{ error: couponFormErrors(t) } as never
		) as never,
		defaultValues: {
			discount_type: 'percent',
		},
	});

	const handleSave = React.useCallback(
		async (data: z.infer<typeof couponFormSchema>) => {
			// A stale render never creates a coupon the cashier may not create.
			if (!caps.canCreateCoupons) return;
			setLoading(true);
			try {
				const created = await createCoupon(data);
				if (created) {
					router.back();
				}
			} finally {
				setLoading(false);
			}
		},
		[caps.canCreateCoupons, createCoupon, router]
	);

	const onSubmit = form.handleSubmit(handleSave);

	// A deep link without publish_shop_coupons and edit_shop_coupons shows no form, as the refund modal (roadmap#627).
	if (!caps.canCreateCoupons) {
		return (
			<Dialog route>
				<DialogContent side="right" size="xl">
					<DialogHeader>
						<DialogTitle>
							<Text>{t('coupons.add_coupon')}</Text>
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
						<Text>{t('coupons.add_coupon')}</Text>
					</DialogTitle>
				</DialogHeader>
				<ErrorBoundary>
					<CouponForm
						form={form}
						footer={{
							intent: {
								label: t('coupons.add_coupon'),
								testID: 'coupon-form-add',
								loading,
								onPress: () => void onSubmit(),
							},
							close: { testID: 'coupon-form-close' },
						}}
					/>
				</ErrorBoundary>
			</DialogContent>
		</Dialog>
	);
}
