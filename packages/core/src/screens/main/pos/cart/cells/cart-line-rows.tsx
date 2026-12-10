import * as React from 'react';
import { View } from 'react-native';

import { useFormContext, useWatch } from 'react-hook-form';
import * as z from 'zod';

import { HStack } from '@wcpos/components/hstack';
import { PropertyAdd, PropertyAddRow, PropertyRow } from '@wcpos/components/property-row';
import { POS_META_KEYS } from '@wcpos/sync-core';

import { useT } from '../../../../../contexts/translations';
import { AmountUnitToggle } from '../../../components/amount-unit-toggle';
import { META_DATA_DEFAULT_ROW, MetaDataForm } from '../../../components/meta-data-form';
import { TaxSelect } from '../../../components/tax-select';
import { useUserCapabilities } from '../../../hooks/use-user-capabilities';

type Prefix = 'line-item' | 'fee-line' | 'shipping-line';

/** A fee's amount as Add fee and the fee sheet both hold it: Woo's text, never below zero. */
export const feeAmountSchema = (message: string) =>
	z
		.string()
		.refine((value) => Number(value) >= 0, { message })
		.optional();
const TAX_MARK = ['tax_status', 'tax_class'];

/** Tax status and class as one fact (property rows rule 4); each change writes its own root. */
export function TaxRow({ prefix }: { prefix: Prefix }) {
	const t = useT();
	const form = useFormContext();
	const [status, taxClass] = useWatch({ control: form.control, name: ['tax_status', 'tax_class'] });
	const { caps } = useUserCapabilities();
	return (
		<PropertyRow prefix={prefix} id="tax" label={t('common.tax')} name={TAX_MARK}>
			<TaxSelect
				// Without edit_woocommerce_pos_taxes the tax is read-only (§3).
				disabled={!caps.canEditTaxes}
				status={status}
				taxClass={taxClass ?? 'standard'}
				onChange={(next) => {
					form.setValue('tax_status', next.tax_status);
					form.setValue('tax_class', next.tax_class);
				}}
				testID={`${prefix}-tax-select`}
				aria-labelledby={`${prefix}-tax-form-item`}
			/>
		</PropertyRow>
	);
}

/** The amount, with the currency / % unit in the row when the line can be a percentage. */
export function AmountRow(props: {
	prefix: Prefix;
	percent?: boolean;
	onPercent?: (next: boolean) => void;
	mark: string | string[];
	/** Read-only unit: the toggle shows the unit and ignores a press. */
	disabled?: boolean;
	children: React.ReactNode;
}) {
	const { prefix, onPercent, disabled } = props;
	const t = useT();
	return (
		<PropertyRow prefix={prefix} id="amount" label={t('pos_cart.amount')} name={props.mark}>
			<HStack className="gap-2">
				<View className="flex-1">{props.children}</View>
				{onPercent && (
					<AmountUnitToggle
						percent={!!props.percent}
						onChange={disabled ? () => undefined : onPercent}
						testID={`${prefix}-percent-switch`}
						aria-labelledby={`${prefix}-amount-form-item`}
						// AmountUnitToggle has no `disabled`; it forwards the rest to its SegmentedControl.
						{...(disabled ? { 'aria-disabled': true } : {})}
					/>
				)}
			</HStack>
		</PropertyRow>
	);
}

/**
 * The till's own keys on a line (`_woocommerce_pos_data`, `_reduced_stock`, the line uuid…) are
 * never rows: a WCPOS-managed key is not shown (rule 11) and stays in the JSON tab and the write.
 * Every other `_` key is a Hidden field (#3090), as on every other record form. The list is the
 * till's fixed set, not "every `_` key the line carries": that read the LIVE item, so a custom field
 * whose key the cashier typed as `_…` was hidden the moment its autosave landed and vanished mid-edit.
 */
const TILL_META_KEYS: readonly string[] = Object.values(POS_META_KEYS).filter((key) =>
	key.startsWith('_')
);

/**
 * The line's custom fields, one row each, then the add row: the caller's offered facts
 * (`children`) and Custom field last (rule 11).
 */
export function CustomFieldRows(props: { prefix: Prefix; children?: React.ReactNode }) {
	const { prefix } = props;
	const t = useT();
	const form = useFormContext();
	return (
		<>
			<MetaDataForm testID={prefix} hiddenKeys={TILL_META_KEYS} />
			<PropertyAddRow>
				{props.children}
				<PropertyAdd
					testID={`${prefix}-add-meta_data`}
					label={t('common.custom_field')}
					onPress={() =>
						form.setValue('meta_data', [
							...(form.getValues('meta_data') ?? []),
							META_DATA_DEFAULT_ROW,
						])
					}
				/>
			</PropertyAddRow>
		</>
	);
}
