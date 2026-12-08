import type { DialogFooterProps } from '@wcpos/components/dialog';

import { useT } from '../../../../../contexts/translations';
import { useUserCapabilities } from '../../../hooks/use-user-capabilities';

interface PrinterFooterProps {
	showOpenDrawer: boolean;
	testLoading: boolean;
	drawerLoading: boolean;
	onOpenDrawer: () => void;
	onTestPrint: () => void;
}

export function usePrinterFooter({
	showOpenDrawer,
	testLoading,
	drawerLoading,
	onOpenDrawer,
	onTestPrint,
}: PrinterFooterProps): DialogFooterProps {
	const t = useT();
	// The drawer button follows open_woocommerce_pos_drawer (Q4).
	const { caps } = useUserCapabilities();
	return {
		record: [
			showOpenDrawer &&
				caps.canOpenDrawer && {
					label: t('settings.open_drawer'),
					testID: 'add-printer-open-drawer-button',
					onPress: onOpenDrawer,
					loading: drawerLoading,
				},
			{
				label: t('settings.test_print'),
				testID: 'add-printer-test-button',
				onPress: onTestPrint,
				loading: testLoading,
			},
		],
		close: { testID: 'printer-dialog-close' },
	};
}
