import { Toast } from '@wcpos/components/toast';

import { showOrderRefusedToast } from './refusal-toast';

jest.mock('@wcpos/components/toast', () => ({ Toast: { show: jest.fn() } }));

// Runs first: it reads the mock's first and second calls.
it("the order-refused toast shows the stored-value lock sentence for tender_taken and the store's sentence otherwise", () => {
	const t = ((key: string) => key) as never;
	const router = { push: jest.fn() };
	showOrderRefusedToast({
		t,
		router,
		rejection: { status: 422, reason: 'tender_taken', message: 'Raw store sentence' },
	});
	expect(Toast.show).toHaveBeenNthCalledWith(
		1,
		expect.objectContaining({ description: 'pos_cart.stored_value_locked' })
	);
	showOrderRefusedToast({
		t,
		router,
		rejection: { status: 400, reason: 'rest_invalid_param', message: 'Bad param' },
	});
	expect(Toast.show).toHaveBeenNthCalledWith(
		2,
		expect.objectContaining({ description: 'Bad param' })
	);
});

const t = ((key: string) => `t:${key}`) as never;
const router = { push: jest.fn() } as never;
const show = (rejection: { status?: number; reason?: string; message?: string }) => {
	showOrderRefusedToast({ t, router, rejection: rejection as never });
	return jest.mocked(Toast.show).mock.calls.at(-1)?.[0] as { title: string; description: string };
};

it('a permission code reads as the app’s own line, not the store’s sentence', () => {
	const toast = show({
		status: 403,
		reason: 'wcpos_order_status_not_permitted',
		message: 'You are not allowed to change order status.',
	});
	expect(toast.title).toBe('t:pos_checkout.order_refused');
	expect(toast.description).toBe('t:permissions.refused_status');
});

it('any other code keeps the store’s sentence', () => {
	expect(show({ status: 400, reason: 'bad', message: 'Store says no.' }).description).toBe(
		'Store says no.'
	);
});
