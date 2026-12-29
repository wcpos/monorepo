import * as React from 'react';

import { ErrorBoundary } from '@wcpos/components/error-boundary';
import { FallbackScreen } from '@wcpos/components/error-boundary/fallback-screen';
import { Suspense } from '@wcpos/components/suspense';

import { POSProductsPane } from '../../../../../components/pos-products-pane';
import { TillInteractiveMarker } from '../../../../../components/till-interactive-marker';

export default function POSProductsTab() {
	return (
		<ErrorBoundary FallbackComponent={FallbackScreen}>
			<Suspense>
				<POSProductsPane>
					{/* The phone's logged-in entry screen: time-to-interactive is the till's
					    mount, as on the columns layout (lib/observe.ts). */}
					<TillInteractiveMarker />
				</POSProductsPane>
			</Suspense>
		</ErrorBoundary>
	);
}
