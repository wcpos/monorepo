import { PERMISSION_REFUSALS } from '@wcpos/sync-core';

import { permissionMessage } from './permission-message';

const t = (key: string) => key;

describe('permissionMessage', () => {
	it.each(Object.entries(PERMISSION_REFUSALS))(
		'has the table’s line for %s, so no store code goes silent',
		(code, entry) => {
			expect(permissionMessage(t, code)).toBe(t(entry.messageKey));
		}
	);

	it.each([['wcpos_x_not_permitted'], [undefined], [7]])('is null for %p', (code) => {
		expect(permissionMessage(t, code)).toBeNull();
	});
});
