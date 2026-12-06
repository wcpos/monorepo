import { storedValueOfflineText, storedValueRefusalText } from './refusal';

const mockWarn = jest.fn();
jest.mock('@wcpos/utils/logger', () => ({
	getLogger: () => ({ warn: (...args: unknown[]) => mockWarn(...args) }),
}));

it.each<[string, string | null, string]>([
	['instrument_unusable', 'apply_before_tax', 'pos_checkout.stored_value_apply_before_tax'],
	['instrument_unusable', 'expired', 'pos_checkout.stored_value_expired'],
	['instrument_unusable', 'inactive', 'pos_checkout.stored_value_not_for_this_sale'],
	['instrument_unusable', 'restricted', 'pos_checkout.stored_value_not_for_this_sale'],
	['instrument_unusable', 'empty', 'pos_checkout.stored_value_empty'],
	['instrument_unusable', 'wrong_currency', 'pos_checkout.stored_value_wrong_currency'],
	['currency_mismatch', null, 'pos_checkout.stored_value_wrong_currency'],
	['instrument_not_found', null, 'pos_checkout.stored_value_not_found'],
	['held_elsewhere', null, 'pos_checkout.stored_value_held_elsewhere'],
	['insufficient_balance', null, 'pos_checkout.stored_value_balance_changed'],
	['instrument_busy', null, 'pos_checkout.stored_value_busy'],
	['busy', null, 'pos_checkout.stored_value_busy'],
	['order_busy', null, 'pos_checkout.stored_value_busy'],
	['sale_closed', null, 'pos_checkout.stored_value_sale_closed'],
	['order_changed', null, 'pos_checkout.stored_value_order_changed'],
	['redeem_exceeds_total', null, 'pos_checkout.stored_value_exceeds_total'],
	['key_reused', null, 'pos_checkout.stored_value_key_reused'],
	['host_error', null, 'pos_checkout.stored_value_host_error'],
	['tender_taken', null, 'pos_checkout.stored_value_tender_taken'],
	['void_failed', null, 'pos_checkout.stored_value_void_failed'],
	['instrument_unusable', 'customer_mismatch', 'pos_checkout.stored_value_refused'],
	['unmapped', null, 'pos_checkout.stored_value_refused'],
])('%s (%s) translates %s', (code, reason, key) => {
	const translate = jest.fn(() => 'translated sentence');
	expect(storedValueRefusalText({ code, reason }, translate)).toBe('translated sentence');
	expect(translate).toHaveBeenCalledWith(key);
});

it('unknown code is logged', () => {
	const refusal = { code: 'order_not_open', reason: 'unexpected' };
	expect(storedValueRefusalText(refusal, (key) => key)).toBe('pos_checkout.stored_value_refused');
	expect(mockWarn).toHaveBeenCalledWith('Stored value refusal has no sentence', {
		context: refusal,
	});
});

it('instrument_unusable with no reason is the generic sentence', () => {
	expect(storedValueRefusalText({ code: 'instrument_unusable' }, (key) => key)).toBe(
		'pos_checkout.stored_value_refused'
	);
});

it('offline sentence', () => {
	const translate = jest.fn(() => 'translated offline sentence');
	expect(storedValueOfflineText(translate)).toBe('translated offline sentence');
	expect(translate).toHaveBeenCalledWith('pos_checkout.stored_value_offline');
});
