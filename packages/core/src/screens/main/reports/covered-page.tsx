import * as React from 'react';
import { View } from 'react-native';

import { cn } from '@wcpos/components/lib/utils';

/** `cover` is the phone page in front, or undefined when the page itself is showing. */
export function CoveredPage({
	cover,
	children,
}: React.PropsWithChildren<{ cover?: React.ReactNode }>) {
	const covered = !!cover;
	return (
		<View className="min-h-0 flex-1">
			{/* Keep the page mounted to preserve its scroll position, the till strip's answer and the chart. */}
			<View
				testID="covered-page"
				className={cn('min-h-0 flex-1', covered && 'pointer-events-none')}
				aria-hidden={covered}
				{...(covered ? { inert: true } : {})}
			>
				{children}
			</View>
			{covered && <View className="bg-background absolute inset-0">{cover}</View>}
		</View>
	);
}
