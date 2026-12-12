import * as React from 'react';
import { type StyleProp, StyleSheet, useWindowDimensions, type ViewStyle } from 'react-native';

import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { Platform } from '@wcpos/utils/platform';

const NATIVE_POPOVER_MAX_HEIGHT = 300;
const NATIVE_POPOVER_VERTICAL_PADDING = 16;
const NATIVE_SEARCH_INPUT_HEIGHT_WITH_MARGIN = 48;
const NATIVE_LIST_MIN_ITEM_HEIGHT = 36;
const NATIVE_LIST_MAX_HEIGHT =
	NATIVE_POPOVER_MAX_HEIGHT -
	NATIVE_POPOVER_VERTICAL_PADDING -
	NATIVE_SEARCH_INPUT_HEIGHT_WITH_MARGIN;

// A phone bottom sheet takes at most this fraction of the viewport; the list inside it
// gets what is left after the search input, sheet padding and the bottom safe-area inset,
// capped so a tall phone does not turn the sheet into a full-screen list.
const PHONE_SHEET_VIEWPORT_FRACTION = 0.7;
const PHONE_SHEET_LIST_MAX_HEIGHT = 420;

function getPhoneSheetMaxHeight(viewportHeight: number) {
	return Math.round(viewportHeight * PHONE_SHEET_VIEWPORT_FRACTION);
}

function getPhoneSheetListMaxHeight(viewportHeight: number, bottomInset: number) {
	const available =
		getPhoneSheetMaxHeight(viewportHeight) -
		NATIVE_POPOVER_VERTICAL_PADDING -
		NATIVE_SEARCH_INPUT_HEIGHT_WITH_MARGIN -
		bottomInset;
	return Math.max(NATIVE_LIST_MIN_ITEM_HEIGHT, Math.min(PHONE_SHEET_LIST_MAX_HEIGHT, available));
}

/**
 * Phone bottom-sheet geometry. The insets context is read directly (not via
 * `useSafeAreaInsets`) so the component still renders where no SafeAreaProvider
 * is mounted, such as component tests and web.
 */
function usePhoneSheetMetrics() {
	const { height } = useWindowDimensions();
	const insets = React.useContext(SafeAreaInsetsContext);
	const bottomInset = insets?.bottom ?? 0;
	return {
		maxHeight: getPhoneSheetMaxHeight(height),
		bottomInset,
		listMaxHeight: getPhoneSheetListMaxHeight(height, bottomInset),
	};
}

function getNativeListHeight(
	itemCount: number,
	estimatedItemSize: number,
	maxHeight = NATIVE_LIST_MAX_HEIGHT
) {
	const itemHeight = Math.max(estimatedItemSize, NATIVE_LIST_MIN_ITEM_HEIGHT);
	return Math.min(itemCount * itemHeight, maxHeight);
}

// The two below read the app's platform module per render, as the pickers did.

/** A searched list's native frame for its rows, room for one (an empty state's); undefined on web, where it sizes by flex. */
function getNativeListFrame(
	rowCount: number,
	estimatedItemSize: number,
	maxHeight: number
): ViewStyle | undefined {
	if (Platform.OS === 'web') return undefined;
	return {
		height: getNativeListHeight(Math.max(rowCount, 1), estimatedItemSize, maxHeight),
		maxHeight,
	};
}

/** A searched list's anchored panel: natively capped after the caller's style; on web the caller's style. */
function capNativePanel(style: StyleProp<ViewStyle>) {
	if (Platform.OS === 'web') return style;
	return StyleSheet.flatten([style, { maxHeight: NATIVE_POPOVER_MAX_HEIGHT }]);
}

export {
	capNativePanel,
	getNativeListFrame,
	usePhoneSheetMetrics,
	getPhoneSheetListMaxHeight,
	getPhoneSheetMaxHeight,
	PHONE_SHEET_LIST_MAX_HEIGHT,
	NATIVE_LIST_MAX_HEIGHT,
	NATIVE_LIST_MIN_ITEM_HEIGHT,
	NATIVE_POPOVER_MAX_HEIGHT,
	NATIVE_POPOVER_VERTICAL_PADDING,
	NATIVE_SEARCH_INPUT_HEIGHT_WITH_MARGIN,
	getNativeListHeight,
};
