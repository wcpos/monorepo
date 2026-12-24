import { readTillSettings } from '../../src/user-db/till-settings-wire';

const allLocks = {
	auto_show_receipt: true,
	auto_print_receipt: false,
	quick_discounts: false,
	default_customer: false,
	currency_format: true,
	tax_display: false,
};

it('reads values and locks into app shape', () => {
	expect(
		readTillSettings({
			id: 1,
			auto_show_receipt: false,
			auto_print_receipt: true,
			quick_discounts: [5, 12.5, 100],
			till_locks: allLocks,
		})
	).toEqual({
		values: { auto_show_receipt: false, auto_print_receipt: true, quick_discounts: [5, 12.5, 100] },
		locks: allLocks,
	});
});

it('drops wrong types and unknown keys', () => {
	expect(
		readTillSettings({
			auto_show_receipt: 'yes',
			auto_print_receipt: false,
			quick_discounts: [5, 10, 15, 20, 25, 30, 40, 50, 60],
			till_locks: { ...allLocks, currency_format: 'true', unknown_group: true },
		})
	).toEqual({
		values: { auto_print_receipt: false },
		locks: {
			auto_show_receipt: true,
			auto_print_receipt: false,
			quick_discounts: false,
			default_customer: false,
			tax_display: false,
		},
	});
	for (const quick_discounts of [[0], [101], [Number.NaN], ['5'], 'five']) {
		expect(readTillSettings({ quick_discounts }).values).toBeUndefined();
	}
	expect(readTillSettings({ till_locks: [true] }).locks).toBeUndefined();
	expect(readTillSettings({ till_locks: null }).locks).toBeUndefined();
});

it('keeps eight quick discounts', () => {
	const quick_discounts = [5, 10, 15, 20, 25, 30, 40, 50];
	expect(readTillSettings({ quick_discounts }).values).toEqual({ quick_discounts });
});

it("an older plugin's payload is 'not sent', not 'unlocked'", () => {
	expect(readTillSettings({ id: 1, currency: 'USD' })).toEqual({
		values: undefined,
		locks: undefined,
	});
});
