import { WOO_REST_CANNOT_DELETE } from '@wcpos/sync-core';

import { WriteOutcomeError } from '../src/await-write-outcome';
import { voidRefusalKind } from '../src/mutations/void-order';

const rejected = (reason?: string, status = 403) =>
	new WriteOutcomeError('write-rejected', 'delete-1', status, reason);

describe('voidRefusalKind (roadmap#627)', () => {
	it('a permission refusal is refused, never a conversion to cancelled', () => {
		expect(voidRefusalKind(rejected('wcpos_void_not_permitted'))).toBe('refused');
		expect(voidRefusalKind(rejected('wcpos_order_status_not_permitted'))).toBe('refused');
	});

	it('an unknown not_permitted code is the store refusing the cashier too', () => {
		expect(voidRefusalKind(rejected('wcpos_teleport_not_permitted'))).toBe('refused');
		expect(voidRefusalKind(rejected('wcpos_not_permitted_teleport'))).toBeNull();
	});

	it('the store keeping an undeletable sale is still kept-cancelled', () => {
		expect(voidRefusalKind(rejected(WOO_REST_CANNOT_DELETE))).toBe('kept-cancelled');
	});

	it('any other answer is neither', () => {
		expect(voidRefusalKind(rejected('woocommerce_rest_invalid_id', 400))).toBeNull();
		expect(voidRefusalKind(rejected(undefined))).toBeNull();
		expect(voidRefusalKind(new Error('wcpos_void_not_permitted'))).toBeNull();
		expect(voidRefusalKind(undefined)).toBeNull();
	});
});
