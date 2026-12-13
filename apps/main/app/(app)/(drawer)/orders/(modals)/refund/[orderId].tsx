import * as React from 'react';

import { Redirect } from 'expo-router';

import { useAppInfo } from '@wcpos/core/hooks/use-app-info';
import { lazyRest } from '@wcpos/core/screens/main/rest/lazy-screen';

const Screen = lazyRest((m) => m.RefundOrderScreen);

export default function RefundOrderRoute() {
	// Refunds are Pro, and a store without Pro has no refund route. The Orders screen behind
	// this sheet carries the Pro gate (`withProAccess`, same license read), so send the cashier there.
	const { license } = useAppInfo();
	if (!(license?.isPro ?? false)) return <Redirect href="/orders" />;
	return (
		<React.Suspense fallback={null}>
			<Screen />
		</React.Suspense>
	);
}
