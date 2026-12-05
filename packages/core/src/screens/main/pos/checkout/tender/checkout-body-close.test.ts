import {
	type CheckoutBody,
	checkoutBodyFor,
	leaveOrCancel,
	offersCancelPayment,
} from './checkout-body';
import { initialTenderState } from './tender-state';

import type { TenderFlow } from './use-tender-flow';

function flowWith(overrides: Partial<TenderFlow> = {}): TenderFlow {
	return {
		unansweredCommand: false,
		terminalLeg: null,
		hasLiveTerminalLeg: false,
		hasLiveLeg: false,
		liveRows: [],
		retainedRows: [],
		balanceMinor: 1000,
		unansweredAttempt: null,
		state: initialTenderState,
		commands: { dispatch: jest.fn(), takeTender: jest.fn().mockResolvedValue(undefined) },
		...overrides,
	} as TenderFlow;
}

const paid = { balanceMinor: 0, hasLiveLeg: true };
const card = {
	kind: 'card',
	capture_mode: 'device',
	status: 'captured',
} as TenderFlow['liveRows'][number];
const cash = {
	kind: 'cash',
	capture_mode: 'manual',
	status: 'captured',
} as TenderFlow['liveRows'][number];
const unansweredAttempt = {} as NonNullable<TenderFlow['unansweredAttempt']>;

describe('leaveOrCancel on the Done body', () => {
	it.each<
		[
			string,
			Partial<TenderFlow>,
			CheckoutBody,
			'takeTender' | 'leave' | 'request-cancel' | 'nothing',
			boolean | undefined,
		]
	>([
		[
			'D1: a captured terminal payment with no leg on screen finishes the sale',
			{ ...paid, liveRows: [card], retainedRows: [card] },
			'done',
			'takeTender',
			undefined,
		],
		[
			'D2: cash covering the total finishes the sale but still offers Cancel payment',
			{ ...paid, liveRows: [cash] },
			'done',
			'takeTender',
			true,
		],
		[
			'D3: a zero-total sale with nothing taken leaves',
			{ balanceMinor: 0 },
			'done',
			'leave',
			undefined,
		],
		[
			'D4: an open cancel view stays open',
			{ ...paid, liveRows: [cash], state: { ...initialTenderState, view: 'cancel' } },
			'cancel',
			'nothing',
			undefined,
		],
		[
			'D5: the Legacy tab asks to cancel',
			{ ...paid, liveRows: [cash], state: { ...initialTenderState, tab: 'legacy' } },
			'legacy',
			'request-cancel',
			undefined,
		],
		[
			'D6: an unanswered attempt asks to cancel',
			{ ...paid, liveRows: [cash], unansweredAttempt },
			'pane',
			'request-cancel',
			undefined,
		],
		[
			'D7: an unanswered command asks to cancel',
			{ ...paid, liveRows: [cash], unansweredCommand: true },
			'gate',
			'request-cancel',
			undefined,
		],
		[
			'D8: a part-paid sale asks to cancel',
			{ hasLiveLeg: true, liveRows: [cash] },
			'pane',
			'request-cancel',
			undefined,
		],
		['D9: a balance with nothing taken leaves', {}, 'pane', 'leave', undefined],
	])('%s', (_name, overrides, body, action, offersCancel) => {
		const flow = flowWith(overrides);
		const leave = jest.fn();
		expect(checkoutBodyFor(flow)).toBe(body);
		leaveOrCancel(flow, { leave });
		expect(leave).toHaveBeenCalledTimes(action === 'leave' ? 1 : 0);
		expect(jest.mocked(flow.commands.dispatch).mock.calls).toEqual(
			action === 'request-cancel' ? [[{ type: 'request-cancel' }]] : []
		);
		expect(flow.commands.takeTender).toHaveBeenCalledTimes(action === 'takeTender' ? 1 : 0);
		if (offersCancel !== undefined) expect(offersCancelPayment(flow)).toBe(offersCancel);
	});
});
