import * as React from 'react';
import { View } from 'react-native';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'expo-router';
import { useForm } from 'react-hook-form';
import * as z from 'zod';

import { useDialog } from '@wcpos/components/dialog';
import { Icon } from '@wcpos/components/icon';
import {
	Form,
	FormField,
	FormSegmentedControl,
	FormSelect,
	FormSwitch,
	useFormChangeHandler,
} from '@wcpos/components/form';
import { useIsPhone } from '@wcpos/components/lib/device';
import { quickKeys } from '@wcpos/components/price-keypad/quick-keys';
import { PropertyRow, PropertyVerb } from '@wcpos/components/property-row';
import { Text } from '@wcpos/components/text';
import { VStack } from '@wcpos/components/vstack';
import { useDocField } from '@wcpos/query';
import { MAX_QUICK_DISCOUNTS } from '@wcpos/query/user-db';

import { useStoreSession } from '../../../../contexts/app-state';
import { useT } from '../../../../contexts/translations';
import { REPORT_TEMPLATE } from '../../../../services/register-session/use-session-report';
import { useResolvedPrinter } from '../../receipt/hooks/use-resolved-printer';
import { usePrinterOptions } from '../../settings/printer/options';
import {
	columnsFormSchema,
	UISettingsColumnsForm,
	useDialogContext,
} from '../../components/ui-settings';
import { useUISettings } from '../../contexts/ui-settings';
import {
	CART_TILL_SETTING_KEYS,
	type CartTillSettingKey,
	withOwnTillSettings,
} from '../../contexts/ui-settings/till-settings';
import { ensureNumberArray } from './cells/ensure-number-array';
import { QuickDiscountKeys } from './quick-discount-keys';

export const schema = z.object({
	position: z.enum(['left', 'right']),
	openOrdersPosition: z.enum(['top', 'bottom']),
	autoShowReceipt: z.boolean(),
	sortLines: z.enum(['newest_bottom', 'newest_top', 'name', 'price']).optional(),
	autoPrintReceipt: z.boolean(),
	openDrawerOnMovement: z.boolean(),
	quickDiscounts: z.array(z.number()).max(MAX_QUICK_DISCOUNTS).optional(),
	...columnsFormSchema.shape,
});

/**
 *
 */
export function UISettingsForm() {
	const t = useT();
	const phone = useIsPhone();
	const router = useRouter();
	const { close } = useDialog();
	const { resolvedPrinter } = useResolvedPrinter({ template: REPORT_TEMPLATE });
	const drawer = resolvedPrinter?.autoOpenDrawer ? resolvedPrinter : null;
	const { drawerConnectors } = usePrinterOptions();
	const pinLabel = drawerConnectors.find((pin) => pin.value === drawer?.drawerConnector)?.label;
	const goToPrinting = () => {
		close();
		router.push('/settings/printing');
	};
	const sortOptions = [
		{ value: 'newest_bottom', label: t('pos_cart.sort_newest_bottom') },
		{ value: 'newest_top', label: t('pos_cart.sort_newest_top') },
		{ value: 'name', label: t('pos_cart.sort_by_name') },
		{ value: 'price', label: t('pos_cart.sort_by_price') },
	];
	const { uiSettings, getUILabel, getUIDisplayLabel, resetUI, patchUI } = useUISettings('pos-cart');
	const formData = useDocField(uiSettings, (value) => value) as unknown as z.infer<typeof schema>;
	const { setButtonPressHandler } = useDialogContext();
	const { store } = useStoreSession();
	const locks = useDocField(store, (value) => value.till_locks);

	/**
	 * The reset button lives in the dialog footer, outside this form's subtree, so the
	 * handler has to be published back up to UISettingsDialog. It lands in a ref there,
	 * and writing a ref during render is not allowed — hence an effect rather than a
	 * plain call. Nothing here derives state; it only registers the callback.
	 */
	React.useEffect(() => {
		setButtonPressHandler(() => void resetUI());
	}, [setButtonPressHandler, resetUI]);

	/**
	 * Use `values` instead of `defaultValues` + useEffect reset pattern.
	 * This makes the form reactive to external data changes (react-hook-form best practice).
	 */
	const form = useForm({
		resolver: zodResolver(schema as never) as never,
		values: formData,
	});

	/**
	 *
	 */
	useFormChangeHandler({
		form: form as never,
		values: formData,
		// A cashier's change to a till setting is also recorded as their own (roadmap#630).
		onChange: (changes) => void patchUI(withOwnTillSettings(changes) as never),
	});

	/**
	 * A setting the store locks in WP Admin is the store's value, read-only, under the control's
	 * own label, with its testID + `-locked` (roadmap#630). Unlocked, the control is unchanged.
	 */
	const lockable =
		<P extends { field: { name: string; value?: unknown } }>(
			render: (props: P) => React.ReactElement<{ label?: string; testID?: string }>
		) =>
		// eslint-disable-next-line react/display-name -- a FormField render prop, not a component
		(props: P) => {
			const control = render(props);
			const { name, value } = props.field;
			if (!locks?.[CART_TILL_SETTING_KEYS[name as CartTillSettingKey]]) return control;
			return (
				<PropertyRow
					label={control.props.label}
					locked={{ where: t('settings.set_by_your_store') }}
					testID={`${control.props.testID}-locked`}
				>
					{Array.isArray(value)
						? quickKeys(ensureNumberArray(value))
								.map((n) => `${n}%`)
								.join(' · ')
						: !!value}
				</PropertyRow>
			);
		};

	/**
	 *
	 */
	return (
		<VStack space="lg">
			<Form {...form}>
				<VStack>
					<FormField
						control={form.control}
						name="position"
						render={({ field }) => (
							<FormSegmentedControl
								{...field}
								label={getUILabel('position')}
								testID="cart-setting-panel-position"
								segments={[
									{ value: 'left', label: t('pos_cart.cart_left') },
									{ value: 'right', label: t('pos_cart.cart_right') },
								]}
							/>
						)}
					/>
					<FormField
						control={form.control}
						name="openOrdersPosition"
						render={({ field }) => (
							<FormSegmentedControl
								{...field}
								label={getUILabel('openOrdersPosition')}
								testID="open-orders-position"
								segments={[
									{ value: 'top', label: t('common.top') },
									{ value: 'bottom', label: t('common.bottom') },
								]}
							/>
						)}
					/>
					<FormField
						control={form.control}
						name="sortLines"
						render={({ field }) => (
							<View className="gap-1">
								<FormSelect
									{...field}
									label={t('pos_cart.sort_items')}
									value={field.value ?? 'newest_top'}
									options={sortOptions}
									placeholder={t('pos_cart.sort_items')}
									triggerTestID="cart-sort-items"
									portalHost="pos"
								/>
								<Text variant="key">{t('pos_cart.sort_fees_shipping_last')}</Text>
							</View>
						)}
					/>
					<FormField
						control={form.control}
						name="quickDiscounts"
						render={lockable(({ field }) => (
							<QuickDiscountKeys
								value={field.value}
								onChange={field.onChange}
								label={getUILabel('quickDiscounts')}
								testID="cart-setting-quick-discount"
							/>
						))}
					/>
					<FormField
						control={form.control}
						name="autoShowReceipt"
						render={lockable(({ field }) => (
							<FormSwitch
								label={getUILabel('autoShowReceipt')}
								testID="cart-setting-auto-show-receipt"
								{...field}
							/>
						))}
					/>
					<FormField
						control={form.control}
						name="autoPrintReceipt"
						render={lockable(({ field }) => (
							<FormSwitch
								label={getUILabel('autoPrintReceipt')}
								description={
									field.value && !formData?.autoShowReceipt
										? t('pos_cart.auto_print_without_receipt_hint')
										: undefined
								}
								testID="cart-setting-auto-print-receipt"
								{...field}
							/>
						))}
					/>
					<FormField
						control={form.control}
						name="openDrawerOnMovement"
						render={({ field }) => (
							<>
								<FormSwitch
									{...field}
									label={getUILabel('openDrawerOnMovement')}
									description={t('pos_cart.open_drawer_on_movement_help')}
									testID="cart-setting-open-drawer-on-movement"
								/>
								{field.value && (
									<PropertyRow
										indent={!phone}
										label={t('pos_cart.drawer')}
										testID={`cart-setting-drawer-${drawer ? 'printer' : 'none'}`}
										verb={
											<PropertyVerb testID="cart-setting-drawer-verb" onPress={goToPrinting}>
												{drawer ? t('pos_cart.change') : t('pos_cart.set_up')}
											</PropertyVerb>
										}
									>
										{drawer ? (
											`${drawer.name}${pinLabel ? ` · ${pinLabel}` : ''}`
										) : (
											<Text className="text-warning-text">
												<Icon
													name="alert"
													size="sm"
													className="web:inline-flex text-warning-text"
												/>{' '}
												{t('pos_cart.drawer_nothing_opens')}
											</Text>
										)}
									</PropertyRow>
								)}
							</>
						)}
					/>
					<UISettingsColumnsForm getUILabel={getUILabel} getDisplayLabel={getUIDisplayLabel} />
				</VStack>
			</Form>
		</VStack>
	);
}
