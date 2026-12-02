import { isPaidSale } from './paid-sale';

const cash = {
	id: 'cash-1',
	method_id: 'cash',
	amount: '5.00',
	currency: 'USD',
	status: 'captured',
};
const ledger = (...payments: (typeof cash & { reverses?: string })[]) => [
	{ key: '_wcpos_payments', value: { schema: 1, payments } },
];

it('date_paid_gmt alone is paid', () => {
	expect(isPaidSale({ status: 'completed', date_paid_gmt: '2026-11-01T10:00:00' })).toBe(true);
});

it('transaction_id alone is paid', () => {
	expect(isPaidSale({ status: 'processing', transaction_id: 'txn-1' })).toBe(true);
});

it('an unpaid on-hold order is not paid', () => {
	expect(isPaidSale({ status: 'on-hold' })).toBe(false);
});

it('an on-hold order re-opens even with captured money', () => {
	const cheque = { ...cash, method_id: 'cheque', amount: '10.00' };
	expect(isPaidSale({ status: 'on-hold', meta_data: ledger(cheque) })).toBe(false);
	expect(isPaidSale({ status: 'on-hold', date_paid_gmt: '2026-11-01T10:00:00' })).toBe(false);
});

it('an offline device authorization is paid', () => {
	const card = { ...cash, method_id: 'card', capture_mode: 'device', status: 'authorized' };
	const offline = { ...card, recorded_offline: true };
	expect(isPaidSale({ status: 'completed', meta_data: ledger(offline) })).toBe(true);
	expect(isPaidSale({ status: 'completed', meta_data: ledger(card) })).toBe(false);
});

it('a sale still being paid is never a paid sale', () => {
	expect(isPaidSale({ status: 'failed', meta_data: ledger(cash) })).toBe(false);
});

it('a captured row its reversal cancels is not paid', () => {
	const reversal = { ...cash, id: 'reverse-1', amount: '-5.00', reverses: cash.id };
	expect(isPaidSale({ status: 'completed', meta_data: ledger(cash, reversal) })).toBe(false);
});
