import { Toast } from '@wcpos/components/toast';

import { showOrderRefusedToast } from './refusal-toast';

jest.mock('@wcpos/components/toast', () => ({ Toast: { show: jest.fn() } }));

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
