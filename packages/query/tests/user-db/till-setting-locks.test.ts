import { getTillSettingLockPatch } from '../../src/user-db/till-setting-locks';

const open = {
	auto_show_receipt: false,
	auto_print_receipt: false,
	quick_discounts: false,
	default_customer: false,
	currency_format: false,
	tax_display: false,
};
const locked = (group: keyof typeof open) => ({ ...open, [group]: true });

// The till's own currency format and the store's, as the normalized payload carries them.
const tillCurrency = {
	currency: 'EUR',
	currency_pos: 'right_space',
	price_thousand_sep: '.',
	price_decimal_sep: ',',
	price_num_decimals: 3,
};
const storeCurrency = {
	currency: 'USD',
	currency_pos: 'left',
	price_thousand_sep: ',',
	price_decimal_sep: '.',
	price_num_decimals: 2,
};

it('a payload with no lock data patches nothing', () => {
	const current = { ...tillCurrency, till_setting_stash: { currency: 'GBP' } };
	expect(getTillSettingLockPatch(current, { ...storeCurrency })).toEqual({});
	expect(getTillSettingLockPatch(current, {}, { discardStash: true })).toEqual({});
});

it("locked default customer: the store's customer wins and the till's own is stashed", () => {
	const current = { default_customer: 12, default_customer_is_cashier: true };
	const patch = getTillSettingLockPatch(current, {
		default_customer: 0,
		default_customer_is_cashier: false,
		till_locks: locked('default_customer'),
	});
	expect(patch).toEqual({
		default_customer: 0,
		default_customer_is_cashier: false,
		till_setting_stash: { default_customer: 12, default_customer_is_cashier: true },
	});
});

it("locked currency format: the store's values replace the till's and the till's own are stashed", () => {
	const patch = getTillSettingLockPatch(
		{ ...tillCurrency, default_customer: 12 },
		{ ...storeCurrency, default_customer: 0, till_locks: locked('currency_format') }
	);
	expect(patch).toEqual({ ...storeCurrency, till_setting_stash: tillCurrency });
});

it("locked tax display: the store's four display values win", () => {
	const current = {
		tax_display_shop: 'excl',
		tax_display_cart: 'excl',
		price_display_suffix: '',
		tax_total_display: 'itemized',
	};
	const incoming = {
		tax_display_shop: 'incl',
		tax_display_cart: 'incl',
		price_display_suffix: 'incl. VAT',
		tax_total_display: 'single',
	};
	expect(
		getTillSettingLockPatch(current, { ...incoming, till_locks: locked('tax_display') })
	).toEqual({ ...incoming, till_setting_stash: current });
});

it("unlocked with a saved value: the till's own value stays", () => {
	expect(getTillSettingLockPatch(tillCurrency, { ...storeCurrency, till_locks: open })).toEqual({});
});

it("unlocking currency format gives back the cashier's stashed values", () => {
	const current = { ...storeCurrency, till_setting_stash: tillCurrency };
	expect(getTillSettingLockPatch(current, { ...storeCurrency, till_locks: open })).toEqual({
		...tillCurrency,
		till_setting_stash: {},
	});
});

it("a second locked sync does not overwrite the stash with the store's value", () => {
	const first = getTillSettingLockPatch(tillCurrency, {
		...storeCurrency,
		till_locks: locked('currency_format'),
	});
	const afterFirst = { ...tillCurrency, ...first };
	const second = getTillSettingLockPatch(afterFirst, {
		...storeCurrency,
		currency: 'CAD',
		till_locks: locked('currency_format'),
	});
	expect(second).toEqual({ currency: 'CAD' });
	expect(first.till_setting_stash).toEqual(tillCurrency);
});

it('discardStash empties the stash without restoring', () => {
	const current = { ...storeCurrency, till_setting_stash: tillCurrency };
	expect(
		getTillSettingLockPatch(current, { ...storeCurrency, till_locks: open }, { discardStash: true })
	).toEqual({ till_setting_stash: {} });
});

it('locks never touch tax_based_on, thousands_group_style or wc_price_decimals', () => {
	const allLocked = Object.fromEntries(Object.keys(open).map((group) => [group, true]));
	const patch = getTillSettingLockPatch(
		{ tax_based_on: 'base', thousands_group_style: 'lakh', wc_price_decimals: 3 },
		{
			tax_based_on: 'shipping',
			thousands_group_style: 'thousand',
			wc_price_decimals: 2,
			till_locks: allLocked,
		}
	);
	expect(patch).toEqual({});
});

it('compares plain toJSON data, never RxDocument property proxies', () => {
	const document = {
		toJSON: () => ({ ...tillCurrency }),
		get currency() {
			throw new Error('read through the proxy');
		},
	};
	expect(
		getTillSettingLockPatch(document as unknown as Record<string, unknown>, {
			...storeCurrency,
			till_locks: locked('currency_format'),
		})
	).toEqual({ ...storeCurrency, till_setting_stash: tillCurrency });
});
