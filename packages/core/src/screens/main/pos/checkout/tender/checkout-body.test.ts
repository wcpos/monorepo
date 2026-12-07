import {
	type CheckoutBody,
	checkoutBodyFor,
	leaveOrCancel,
	offersCancelPayment,
} from './checkout-body';
import { initialTenderState } from './tender-state';

import type { TenderFlow } from './use-tender-flow';

type Row = TenderFlow['liveRows'][number];
type Leg = NonNullable<TenderFlow['terminalLeg']>;
const cash = { id: 'cash', kind: 'cash', capture_mode: 'manual', status: 'captured' } as Row;
const card = { id: 'card', kind: 'card', capture_mode: 'server', status: 'captured' } as Row;
const pending = { ...card, status: 'pending' } as Row;
const terminalLeg = { phase: 'polling', row: pending } as Leg;
const capturedLeg = { phase: 'final', outcome: 'captured', row: card } as Leg;
const retainedCard = { liveRows: [card], retainedRows: [{ ...card }] };
const unansweredAttempt = {} as NonNullable<TenderFlow['unansweredAttempt']>;

function flowWith(overrides: Partial<TenderFlow> = {}): TenderFlow {
	return {
		unansweredCommand: false,
		online: true,
		saveState: null,
		terminalLeg: null,
		hasLiveTerminalLeg: !!overrides.terminalLeg && overrides.terminalLeg.phase !== 'final',
		liveRows: [],
		retainedRows: [],
		hasLiveLeg: !!overrides.liveRows?.length,
		balanceMinor: 1000,
		unansweredAttempt: null,
		state: initialTenderState,
		commands: { dispatch: jest.fn(), takeTender: jest.fn(async () => {}) },
		...overrides,
	} as TenderFlow;
}

const cancelView = { ...initialTenderState, view: 'cancel' as const };
const legacyTab = { ...initialTenderState, tab: 'legacy' as const };

describe('checkoutBodyFor', () => {
	it.each<[string, Partial<TenderFlow>, CheckoutBody]>([
		['an unanswered command gates the checkout', { unansweredCommand: true }, 'gate'],
		[
			'the gate outranks the cancel view and the Legacy tab',
			{ unansweredCommand: true, state: { ...cancelView, tab: 'legacy' } },
			'gate',
		],
		[
			'a terminal leg on screen keeps its view through an unanswered command',
			{ unansweredCommand: true, terminalLeg },
			'pane',
		],
		['the cancel view', { state: cancelView }, 'cancel'],
		[
			'a live terminal leg is never hidden behind the cancel view',
			{ state: cancelView, terminalLeg, hasLiveTerminalLeg: true },
			'pane',
		],
		[
			'the cancel view outranks the Legacy tab',
			{ state: { ...cancelView, tab: 'legacy' } },
			'cancel',
		],
		['the Legacy tab', { state: legacyTab }, 'legacy'],
		[
			'a live terminal leg keeps the pane on the Legacy tab',
			{ state: legacyTab, terminalLeg, hasLiveTerminalLeg: true },
			'pane',
		],
		[
			'a final terminal leg keeps the pane on the Legacy tab',
			{ state: legacyTab, terminalLeg: capturedLeg },
			'pane',
		],
		['the Legacy tab outranks a zero balance', { state: legacyTab, balanceMinor: 0 }, 'legacy'],
		['nothing left to take offers Done', { balanceMinor: 0 }, 'done'],
		[
			'a captured terminal sale whose completion failed keeps the pane',
			{
				...retainedCard,
				balanceMinor: 0,
				terminalLeg: {
					...capturedLeg,
					settlement: { finishingError: 'local write failed' } as Leg['settlement'],
				},
			},
			'pane',
		],
		[
			'an unanswered attempt keeps the pane at zero',
			{ balanceMinor: 0, unansweredAttempt },
			'pane',
		],
		['a terminal leg on screen keeps the pane at zero', { balanceMinor: 0, terminalLeg }, 'pane'],
		['a balance to take shows the pane', {}, 'pane'],
	])('%s', (_name, overrides, body) => {
		expect(checkoutBodyFor(flowWith(overrides))).toBe(body);
	});
});

describe('leaveOrCancel and offersCancelPayment', () => {
	type Case = [
		string,
		Partial<TenderFlow>,
		'takeTender' | 'leave' | 'request-cancel' | 'nothing',
		boolean,
		CheckoutBody,
	];
	it.each<Case>([
		['no live leg leaves', {}, 'leave', false, 'pane'],
		['a live manual leg asks to cancel', { liveRows: [cash] }, 'request-cancel', true, 'pane'],
		[
			'a live manual leg with the cancel view open does nothing (idempotent)',
			{ liveRows: [cash], state: cancelView },
			'nothing',
			false,
			'cancel',
		],
		[
			'a live terminal leg leaves; it finishes in the background',
			{ liveRows: [pending], terminalLeg },
			'leave',
			false,
			'pane',
		],
		[
			'a voidable cash row still asks to cancel',
			{ liveRows: [cash] },
			'request-cancel',
			true,
			'pane',
		],
		[
			'a captured terminal payment alone lets the cashier leave',
			{ ...retainedCard, balanceMinor: 0 },
			'takeTender',
			false,
			'done',
		],
		[
			'a captured terminal leg still held keeps the pane until it is consumed',
			{ ...retainedCard, balanceMinor: 0, terminalLeg: capturedLeg },
			'leave',
			false,
			'pane',
		],
		[
			"a completed sale's counted cash is not cancelled on leave",
			{ liveRows: [cash], retainedRows: [{ ...cash }], balanceMinor: 0 },
			'takeTender',
			false,
			'done',
		],
		[
			'a voidable row beside a retained one still asks to cancel',
			{ ...retainedCard, liveRows: [card, cash] },
			'request-cancel',
			true,
			'pane',
		],
		[
			'a live terminal leg keeps the pane and lets the cashier leave',
			{ liveRows: [pending], terminalLeg, balanceMinor: 0 },
			'leave',
			false,
			'pane',
		],
		[
			'a partial terminal payment keeps the pane',
			{ ...retainedCard, terminalLeg: capturedLeg },
			'leave',
			false,
			'pane',
		],
		[
			'a partial terminal payment beside voidable cash still asks to cancel',
			{ ...retainedCard, liveRows: [card, cash], terminalLeg: capturedLeg },
			'request-cancel',
			true,
			'pane',
		],
		...(['failed', 'voided', 'released'] as const).map((outcome): Case => [
			`a final ${outcome} leg beside a paid balance keeps the pane until it is dismissed`,
			{
				...retainedCard,
				balanceMinor: 0,
				terminalLeg: {
					...capturedLeg,
					outcome,
					row: { ...card, id: 'other', status: outcome === 'released' ? 'voided' : outcome },
				},
			},
			'leave',
			false,
			'pane',
		]),
		[
			'an unanswered attempt keeps the pane',
			{ ...retainedCard, balanceMinor: 0, terminalLeg: capturedLeg, unansweredAttempt },
			'leave',
			false,
			'pane',
		],
	])('%s', (_name, overrides, action, offers, body) => {
		const flow = flowWith(overrides);
		expect(checkoutBodyFor(flow)).toBe(body);
		const leave = jest.fn();
		leaveOrCancel(flow, { leave });
		expect(leave).toHaveBeenCalledTimes(action === 'leave' ? 1 : 0);
		if (action === 'request-cancel') {
			expect(flow.commands.dispatch).toHaveBeenCalledWith({ type: 'request-cancel' });
		} else {
			expect(flow.commands.dispatch).not.toHaveBeenCalled();
		}
		expect(flow.commands.takeTender).toHaveBeenCalledTimes(action === 'takeTender' ? 1 : 0);
		expect(offersCancelPayment(flow)).toBe(offers);
	});
});
