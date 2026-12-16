import * as React from 'react';
import { View } from 'react-native';

import { PressableSurface } from '../pressable-surface';
import { Text } from '../text';

/**
 * Error-code chip (`SYNC132`). Pressable only when the code exists in the
 * error catalogue — never a dead link.
 */
export function CodeChip({
	code,
	onPress,
	testID,
}: {
	code: string;
	onPress?: () => void;
	testID?: string;
}) {
	const text = <Text className="text-bad font-mono text-xs font-semibold">{code}</Text>;
	const chipClass = 'bg-bad/15 self-end rounded-md px-2 py-0.5';

	if (!onPress) {
		return (
			<View testID={testID} className={chipClass}>
				{text}
			</View>
		);
	}

	return (
		// A button by its code; the surface washes it a step deeper on press and fine-pointer hover.
		<PressableSurface
			testID={testID}
			accessibilityLabel={code}
			onPress={onPress}
			wash="bad"
			className={chipClass}
		>
			{text}
		</PressableSurface>
	);
}
