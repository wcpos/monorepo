import { storedValueContract } from './use-pos-contract';

const pw = {
	id: 'pimwick/pw-gift-cards',
	applies_as: 'tender',
	order_shape: 'reduces_total',
	identifier_types: ['code'],
	offline: 'none',
	restore: 'plugin_status',
	partial_refund: 'none',
	recovery: 'shared_transaction',
	types: [],
};
const smart = {
	...pw,
	id: 'storeapps/smart-coupons',
	order_shape: 'coupon_line',
	tax: 'after',
	types: ['smart_coupon'],
};
const contract = {
	versions: ['2026-12'],
	host_capabilities: ['stored_value'],
	rev: '51bce249ccf9ac98',
	quote_required: 'when_affected',
	extensions: [pw, smart],
};
const pwResult = { id: pw.id, order_shape: 'reduces_total', tax: null, types: [] };
const smartResult = {
	id: smart.id,
	order_shape: 'coupon_line',
	tax: 'after',
	types: ['smart_coupon'],
};

it('both extensions from the full contract', () => {
	expect(storedValueContract(contract)).toEqual({
		rev: contract.rev,
		extensions: [pwResult, smartResult],
	});
});

it('bridge active: only the listed extension', () => {
	const bridge = {
		...contract,
		rev: 'fcd648ff2368f2b8',
		extensions: [pw],
		coupon_types: ['smart_coupon'],
	};
	expect(storedValueContract(bridge)).toEqual({ rev: bridge.rev, extensions: [pwResult] });
});

it('null for a 404 (null value)', () => {
	expect(storedValueContract(null)).toBeNull();
});

it('null without the stored_value capability', () => {
	expect(storedValueContract({ ...contract, host_capabilities: [] })).toBeNull();
});

it('null without version 2026-12', () => {
	expect(storedValueContract({ ...contract, versions: ['2026-11'] })).toBeNull();
});

it('null when no extension is usable', () => {
	expect(storedValueContract({ ...contract, extensions: [] })).toBeNull();
});

it('skips an extension without the code identifier or with offline other than none', () => {
	const extensions = [{ ...pw, identifier_types: ['other'] }, { ...pw, offline: 'allowed' }, smart];
	expect(storedValueContract({ ...contract, extensions })?.extensions).toEqual([smartResult]);
});

it('tax before is kept as before', () => {
	const extensions = [{ ...smart, tax: 'before' }];
	expect(storedValueContract({ ...contract, extensions })?.extensions).toEqual([
		{ ...smartResult, tax: 'before' },
	]);
});
