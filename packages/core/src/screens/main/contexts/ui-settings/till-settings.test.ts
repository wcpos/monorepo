import {
	getCartTillSettingsPatch,
	resolveCartTillSettings,
	seedOwnTillSettings,
	withOwnTillSettings,
} from './till-settings';

const defaults = { autoShowReceipt: true, autoPrintReceipt: false, quickDiscounts: [5, 10, 15] };
const store = { auto_show_receipt: false, auto_print_receipt: true, quick_discounts: [20, 30] };
const own = { autoShowReceipt: true, autoPrintReceipt: false, quickDiscounts: [1, 2, 3] };
const asStore = { autoShowReceipt: false, autoPrintReceipt: true, quickDiscounts: [20, 30] };
const allLocked = { auto_show_receipt: true, auto_print_receipt: true, quick_discounts: true };
const noneLocked = { auto_show_receipt: false, auto_print_receipt: false, quick_discounts: false };

describe.each(['autoShowReceipt', 'autoPrintReceipt', 'quickDiscounts'] as const)('%s', (key) => {
	it('locked → store value, even with an own value', () => {
		expect(resolveCartTillSettings({ own, storeValues: store, locks: allLocked })[key]).toEqual(
			asStore[key]
		);
		// A lock with no store value falls back to the bundled default, never the own value.
		expect(resolveCartTillSettings({ own, storeValues: {}, locks: allLocked })[key]).toEqual(
			defaults[key]
		);
	});

	it('unlocked with an own value → own value', () => {
		expect(resolveCartTillSettings({ own, storeValues: store, locks: noneLocked })[key]).toEqual(
			own[key]
		);
	});

	it('unlocked without one → store value, else bundled default', () => {
		expect(
			resolveCartTillSettings({ own: {}, storeValues: store, locks: noneLocked })[key]
		).toEqual(asStore[key]);
		expect(
			resolveCartTillSettings({ own: {}, storeValues: undefined, locks: undefined })[key]
		).toEqual(defaults[key]);
	});
});

it('seed keeps only the choices that differ from the bundled defaults', () => {
	expect(seedOwnTillSettings({ ...defaults, sortBy: 'id' })).toEqual({});
	expect(
		seedOwnTillSettings({
			autoShowReceipt: false,
			autoPrintReceipt: false,
			quickDiscounts: [5, 10],
		})
	).toEqual({ autoShowReceipt: false, quickDiscounts: [5, 10] });
	expect(seedOwnTillSettings({})).toEqual({});
});

it('withOwnTillSettings mirrors the three keys and leaves receiptOutputType/openCashDrawer and the rest alone', () => {
	const changes = withOwnTillSettings({
		autoPrintReceipt: true,
		receiptOutputType: 'escpos',
		openCashDrawer: true,
		sortLines: 'name',
	});
	expect(changes).toEqual({
		'ownTillSettings.autoPrintReceipt': true,
		autoPrintReceipt: true,
		receiptOutputType: 'escpos',
		openCashDrawer: true,
		sortLines: 'name',
	});
	// The own value is written first, so a resolve between the writes already sees it.
	expect(Object.keys(changes)[0]).toBe('ownTillSettings.autoPrintReceipt');
	expect(withOwnTillSettings({ position: 'left' })).toEqual({ position: 'left' });
});

it('the patch names only the top-level keys that differ from the effective values', () => {
	expect(getCartTillSettingsPatch({ ...defaults }, { ...defaults })).toEqual({});
	expect(getCartTillSettingsPatch({ ...defaults }, { ...defaults, quickDiscounts: [20] })).toEqual({
		quickDiscounts: [20],
	});
});
