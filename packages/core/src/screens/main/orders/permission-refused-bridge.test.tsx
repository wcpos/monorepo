/** @jest-environment jsdom */
import { act, render } from '@testing-library/react';

import { getLogger } from '@wcpos/utils/logger';

import { PermissionRefusedBridge } from './permission-refused-bridge';

type Ack = {
	type: 'write-acknowledged';
	collection: string;
	recordId: string;
	mutationId: string;
	currentRevision: string | null;
	refused?: { code: string; kept: boolean; message?: string }[];
};
let listener: ((event: Ack) => void) | null = null;
const unsubscribe = jest.fn();
const mockRuntime = {
	engine: {
		events: (cb: (event: Ack) => void) => {
			listener = cb;
			return unsubscribe;
		},
	},
};
jest.mock('@wcpos/query', () => ({ useQueryRuntime: () => mockRuntime }));
jest.mock('../../../contexts/translations', () => ({ useT: () => (key: string) => `t:${key}` }));
const warn = getLogger(['test']).warn;

const ack = (refused?: Ack['refused'], collection = 'orders'): Ack => ({
	type: 'write-acknowledged',
	collection,
	recordId: 'order-7',
	mutationId: 'm1',
	currentRevision: 'r2',
	...(refused ? { refused } : {}),
});
const emit = (event: Ack) => act(() => listener?.(event));
const toast = { showToast: true, toast: { type: 'error' } };

beforeEach(() => {
	jest.clearAllMocks();
	listener = null;
});

it('a refused discount is shown once', () => {
	const view = render(<PermissionRefusedBridge />);
	emit(ack([{ code: 'wcpos_discount_not_permitted', kept: false }]));
	expect(warn).toHaveBeenCalledTimes(1);
	expect(warn).toHaveBeenCalledWith('t:permissions.refused_discount', toast);
	view.unmount();
	expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it('a kept refusal says it was kept', () => {
	render(<PermissionRefusedBridge />);
	emit(ack([{ code: 'wcpos_discount_not_permitted', kept: true }]));
	expect(warn).toHaveBeenCalledTimes(1);
	expect(warn).toHaveBeenCalledWith('t:permissions.refused_kept', toast);
});

it('an unknown not_permitted code shows the store’s message', () => {
	render(<PermissionRefusedBridge />);
	emit(ack([{ code: 'wcpos_x_not_permitted', kept: false, message: 'Store says no.' }]));
	expect(warn).toHaveBeenCalledTimes(1);
	expect(warn).toHaveBeenCalledWith('Store says no.', toast);
});

it('an unknown code without a message still shows a line', () => {
	render(<PermissionRefusedBridge />);
	emit(
		ack([
			{ code: 'wcpos_x_not_permitted', kept: false },
			{ code: 'wcpos_coupon_not_permitted', kept: false },
		])
	);
	expect(warn).toHaveBeenCalledTimes(2);
	expect(warn).toHaveBeenNthCalledWith(1, 't:permissions.refused_unnamed', toast);
	expect(warn).toHaveBeenNthCalledWith(2, 't:permissions.refused_coupon', toast);
});

it('a push with no refused key shows nothing', () => {
	render(<PermissionRefusedBridge />);
	emit(ack());
	expect(warn).not.toHaveBeenCalled();
});

it('another collection’s ack shows nothing', () => {
	render(<PermissionRefusedBridge />);
	emit(ack([{ code: 'wcpos_discount_not_permitted', kept: false }], 'products'));
	expect(warn).not.toHaveBeenCalled();
});

it('a tax ID the store kept on a customer is shown once, in the store’s words', () => {
	const message =
		'Another plugin saved the tax ID DE333333333 on this customer, so WCPOS left it as it is.';
	render(<PermissionRefusedBridge />);
	emit(ack([{ code: 'wcpos_tax_id_saved_elsewhere', kept: false, message }], 'customers'));
	expect(warn).toHaveBeenCalledTimes(1);
	expect(warn).toHaveBeenCalledWith(message, toast);
});
