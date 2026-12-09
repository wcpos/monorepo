/** @jest-environment jsdom */
import * as React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import type { ReadonlyWpCredentialsRecord } from '@wcpos/query/user-db';

import { createTestT } from '../../../../../jest/translate';
import { PinPane } from './pin-pane';

// The pane's real verifyPinOnline runs against this http; only the device-local seam is mocked.
const mockHttp = { post: jest.fn() };
let mockOnline = true;
const mockVerifyOffline = jest.fn(async (..._args: unknown[]) => 'unavailable');
const mockStorePinVerifier = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('../../hooks/use-rest-http-client', () => ({ useRestHttpClient: () => mockHttp }));
jest.mock('@wcpos/hooks/use-online-status', () => ({
	useOnlineStatus: () => ({ status: mockOnline ? 'online-website-available' : 'offline' }),
}));
jest.mock('../../../../services/till-lock/verify-pin-offline', () => ({
	storePinVerifier: (...args: unknown[]) => mockStorePinVerifier(...args),
	verifyPinOffline: (...args: unknown[]) => mockVerifyOffline(...args),
	pinStatusOnDevice: () => 'unknown',
}));
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
let mockWeb = false;
jest.mock('@wcpos/utils/platform', () => ({
	Platform: {
		...jest.requireActual('@wcpos/utils/platform').Platform,
		get isWeb() {
			return mockWeb;
		},
	},
}));
// The till-lock barrel also exports the bridge, which loads the whole app-state tree.
jest.mock('../../../../services/till-lock/till-lock-bridge', () => ({
	TillLockBridge: () => null,
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
jest.mock('../../../auth/hooks/use-login-handler', () => ({
	useLoginHandler: () => ({ handleLoginSuccess: jest.fn(), isProcessing: false }),
}));
jest.mock('../../../../hooks/use-wcpos-auth', () => ({ useWcposAuth: () => ({}) }));
jest.mock('@wcpos/utils/logger', () => ({
	...jest.requireActual('@wcpos/utils/logger'),
	log: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const en = createTestT();
const credential = { id: 7, display_name: 'Sam Rivera' } as ReadonlyWpCredentialsRecord;
const onVerified = jest.fn();
const onNoPin = jest.fn();
const storeRefusal = (status: number, code: string) => ({ response: { status, data: { code } } });

function pane() {
	render(
		<PinPane
			credential={credential}
			submitLabel="Unlock"
			onVerified={onVerified}
			onNoPin={onNoPin}
		/>
	);
}
async function submitPin(digits: string) {
	for (const digit of digits) fireEvent.click(screen.getByTestId(`pin-pane-keypad-key-${digit}`));
	await act(async () => fireEvent.click(screen.getByTestId('pin-pane-submit')));
}

beforeEach(() => {
	jest.clearAllMocks();
	mockOnline = true;
	mockWeb = false;
	mockVerifyOffline.mockResolvedValue('unavailable');
});

// The store removed the PIN: this device's verifier goes first, so it can never unlock offline.
it("online 'wcpos_pin_not_set': the device verifier is removed before the password pane", async () => {
	const order: string[] = [];
	mockStorePinVerifier.mockImplementationOnce(async () => void order.push('store'));
	onNoPin.mockImplementationOnce(() => order.push('no-pin'));
	mockHttp.post.mockRejectedValue(storeRefusal(409, 'wcpos_pin_not_set'));
	pane();
	await submitPin('1234');
	expect(mockStorePinVerifier).toHaveBeenCalledWith(7, null);
	expect(order).toEqual(['store', 'no-pin']);
	expect(onVerified).not.toHaveBeenCalled();
	expect(mockVerifyOffline).not.toHaveBeenCalled();
});

it('on web the pane takes focus on open, so typed digits land without a click', () => {
	mockWeb = true;
	pane();
	const root = screen.getByTestId('pin-pane-field').parentElement!;
	expect(document.activeElement).toBe(root);
	for (const key of ['1', '2', '3']) fireEvent.keyDown(document.activeElement!, { key });
	expect(screen.getByTestId('pin-pane-field').textContent).toBe('•••');
});

it("offline 'locked': the locked-on-device line names the cashier, with the Offline badge and a held pad", async () => {
	mockOnline = false;
	mockVerifyOffline.mockResolvedValue('locked');
	pane();
	await submitPin('1234');
	expect(mockVerifyOffline).toHaveBeenCalledWith(7, '1234');
	expect(
		screen.getByText(
			'Too many wrong PINs. Sam Rivera is locked on this device until it reconnects. Someone else can still take over.'
		)
	).toBeTruthy();
	expect(screen.queryByText(en('register.check_connection_then_try_again'))).toBeNull();
	expect(screen.getByText(en('common.status_offline'))).toBeTruthy();
	expect(screen.getByTestId('pin-pane-keypad-key-1').getAttribute('aria-disabled')).toBe('true');
	expect(screen.getByTestId('pin-pane-submit').getAttribute('aria-disabled')).toBe('true');
	expect(mockHttp.post).not.toHaveBeenCalled();
});

// B1 at the pane: a 200 that does not name the cashier never lifts the lock and never verifies.
it.each([
	['an HTML page', '<html><body>Sign in to the hotel wifi</body></html>'],
	['another user', { id: 8, pin_verifier: { alg: 'pbkdf2-sha256' } }],
	['an empty string', ''],
	['null', null],
])(
	'online 200 with %s: no lift, no onVerified, and the offline check runs',
	async (_label, data) => {
		mockHttp.post.mockResolvedValue({ data, status: 200 });
		pane();
		await submitPin('1234');
		expect(mockHttp.post).toHaveBeenCalledTimes(1);
		expect(mockStorePinVerifier).not.toHaveBeenCalled();
		expect(onVerified).not.toHaveBeenCalled();
		expect(mockVerifyOffline).toHaveBeenCalledWith(7, '1234');
		expect(screen.getByText(en('register.check_connection_then_try_again'))).toBeTruthy();
	}
);

// A store answer that is not ok never reaches the device check, even when the device would say ok.
it.each([
	['wcpos_pin_forbidden', 403, en('register.check_connection_then_try_again')],
	['wcpos_pin_disabled', 403, en('register.check_connection_then_try_again')],
	['wcpos_pin_invalid', 403, en('register.check_connection_then_try_again')],
	['wcpos_pin_refused', 403, en('register.wrong_pin')],
	['wcpos_pin_locked', 429, en('register.pin_tries_locked', { minutes: 15 })],
])('online %s (%i): the device check never runs and nothing lifts', async (code, status, text) => {
	mockVerifyOffline.mockResolvedValue('ok');
	mockHttp.post.mockRejectedValue(storeRefusal(status, code));
	pane();
	await submitPin('1234');
	expect(mockHttp.post).toHaveBeenCalledTimes(1);
	expect(mockVerifyOffline).not.toHaveBeenCalled();
	expect(onVerified).not.toHaveBeenCalled();
	expect(mockStorePinVerifier).not.toHaveBeenCalled();
	expect(screen.getByText(text)).toBeTruthy();
});

it('online lockout with Retry-After 30 s reads "Too many tries. Try again in 1 min."', async () => {
	mockHttp.post.mockRejectedValue({
		response: { status: 429, data: { code: 'wcpos_pin_locked' }, headers: { 'retry-after': '30' } },
	});
	pane();
	await submitPin('1234');
	expect(screen.getByText('Too many tries. Try again in 1 min.')).toBeTruthy();
});
