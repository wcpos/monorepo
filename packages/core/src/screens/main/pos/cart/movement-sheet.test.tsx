/** @jest-environment jsdom */
import * as React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import type { DialogFooterProps } from '@wcpos/components/dialog';

import { MovementSheet } from './movement-sheet';

const mockRecord = jest.fn(async () => ({ id: 'row' }));
const mockKick = jest.fn(async () => {});
const done = jest.fn();
const close = jest.fn();
let mockSetting = true;
let mockPermission = true;
let mockPrinter = true;
let mockPhone = false;
jest.mock('../../contexts/ui-settings', () => ({
	useUISettings: () => ({ uiSettings: { openDrawerOnMovement: mockSetting } }),
}));
jest.mock('../../receipt/hooks/use-resolved-printer', () => ({
	useResolvedPrinter: () => ({ resolvedPrinter: { autoOpenDrawer: mockPrinter } }),
}));
jest.mock('../../../../services/register-session/use-session-report', () => ({
	REPORT_TEMPLATE: { id: 'register-session' },
	useSessionReport: () => ({ openDrawer: mockKick }),
}));
jest.mock('../../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => ({
		actions: { recordMovement: mockRecord },
		expected: { cash: '5' },
		binding: { registerName: 'Front' },
		canOpenDrawer: mockPermission,
	}),
}));
jest.mock('../../../../contexts/app-state', () => ({ useAppState: () => ({ store: {} }) }));
jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));
jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ format: String }),
}));
jest.mock('@wcpos/components/lib/device', () => ({ useIsPhone: () => mockPhone }));
jest.mock('@wcpos/components/input', () => ({
	Input: jest.requireActual('react-native').TextInput,
}));
jest.mock('../../components/register-count', () => ({
	RegisterAmount: jest.requireActual('react-native').TextInput,
}));
jest.mock('@wcpos/components/chip', () => ({ Chip: () => null }));
jest.mock('@wcpos/components/keypad', () => ({
	DIGIT_ROWS: [],
	decimalRow: () => [],
	Keypad: () => null,
}));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
jest.mock('@wcpos/components/text', () => ({
	Text: ({
		children,
		className,
		testID,
	}: React.ComponentProps<typeof import('@wcpos/components/text').Text>) => (
		<span data-testid={testID} className={className}>
			{children}
		</span>
	),
}));
jest.mock('@wcpos/components/dialog', () => {
	const dialog = jest.requireActual('@wcpos/components/dialog/testing');
	return {
		...dialog,
		DialogDescription: ({
			testID,
			className,
			children,
		}: React.ComponentProps<typeof import('@wcpos/components/dialog').DialogDescription>) => (
			<p data-testid={testID} className={className}>
				{children}
			</p>
		),
		DialogFooter: (props: DialogFooterProps) => (
			<div data-testid="footer" data-icon={props.intent && props.intent.icon}>
				<dialog.DialogFooter {...props} />
			</div>
		),
	};
});

beforeEach(() => {
	jest.clearAllMocks();
	mockPhone = false;
	mockSetting = mockPermission = mockPrinter = true;
});
function prepare(type: 'paid_in' | 'paid_out' = 'paid_in') {
	render(<MovementSheet type={type} onDone={done} onOpenChange={close} />);
	fireEvent.change(screen.getByTestId('movement-amount'), { target: { value: '10' } });
	fireEvent.change(screen.getByTestId('movement-reason'), { target: { value: 'Change' } });
	return screen.getByTestId('movement-confirm');
}
const confirm = (button: HTMLElement) => act(async () => void fireEvent.click(button));
const icon = () => screen.getByTestId('footer').getAttribute('data-icon');

it('puts the drawer tag on its own line, with no separator before it', () => {
	prepare();
	const text = screen.getByTestId('movement-after').textContent ?? '';
	const figure = screen.getByTestId('movement-after-figure').textContent ?? '';
	const tag = screen.getByTestId('movement-drawer-tag').textContent ?? '';
	const tagAt = text.lastIndexOf(tag);
	expect(tag).not.toBe('');
	expect(text.slice(0, tagAt).endsWith('\n')).toBe(true);
	expect(text.slice(text.lastIndexOf(figure) + figure.length, tagAt)).not.toContain('·');
});

it('keeps the subtitle left-aligned on phones with the drawer tag inside it', () => {
	mockPhone = true;
	prepare();
	const subtitle = screen.getByTestId('movement-after');
	expect(subtitle.className).not.toContain('text-center');
	expect(subtitle.contains(screen.getByTestId('movement-drawer-tag'))).toBe(true);
});

it('paid in with the drawer setting off records and never kicks', async () => {
	mockSetting = false;
	const button = prepare();
	expect(button.textContent).toBe('register.put_in');
	expect(icon()).toBeNull();
	expect(screen.queryByTestId('movement-drawer-tag')).toBeNull();
	expect(screen.queryByTestId('movement-drawer-locked')).toBeNull();
	await confirm(button);
	expect(mockRecord).toHaveBeenCalledWith({ type: 'paid_in', amount: '10', reason: 'Change' });
	expect(mockKick).not.toHaveBeenCalled();
	expect(done).toHaveBeenCalledWith('row', 'paid_in', '10', undefined);
});

it('paid in with the setting on records, then kicks, then closes', async () => {
	const button = prepare();
	expect(button.textContent).toBe('register.put_in');
	expect(icon()).toBe('register');
	expect(
		screen.getByTestId('movement-after').contains(screen.getByTestId('movement-drawer-tag'))
	).toBe(true);
	await confirm(button);
	expect(done).toHaveBeenCalledWith('row', 'paid_in', '10', 'opened');
	expect(close).toHaveBeenCalledWith(false);
	const calls = [mockRecord, mockKick, done, close].map((fn) => fn.mock.invocationCallOrder);
	expect(calls.every((orders) => orders.length === 1)).toBe(true);
	expect(calls.flat()).toEqual(calls.flat().sort((first, second) => first - second));
});

it('an overdraw asks first and kicks only on the confirm that records', async () => {
	const button = prepare('paid_out');
	await confirm(button);
	expect(screen.getByTestId('movement-over-drawer')).toBeTruthy();
	expect(mockRecord).not.toHaveBeenCalled();
	expect(mockKick).not.toHaveBeenCalled();
	await confirm(button);
	expect(done).toHaveBeenCalledWith('row', 'paid_out', '10', 'opened');
	expect(mockRecord.mock.invocationCallOrder[0]).toBeLessThan(mockKick.mock.invocationCallOrder[0]);
});

it('a failed kick keeps the movement and closes the sheet', async () => {
	mockKick.mockRejectedValueOnce(new Error('drawer jammed'));
	await confirm(prepare());
	expect(mockRecord).toHaveBeenCalledTimes(1);
	expect(done).toHaveBeenCalledTimes(1);
	expect(done).toHaveBeenCalledWith('row', 'paid_in', '10', 'failed');
	expect(close).toHaveBeenCalledWith(false);
	expect(screen.queryByText(/drawer jammed/)).toBeNull();
});

it('a failed record never kicks', async () => {
	mockRecord.mockRejectedValueOnce(new Error('record refused'));
	await confirm(prepare());
	expect(screen.getByText(/record refused/)).toBeTruthy();
	expect(mockKick).not.toHaveBeenCalled();
	expect(done).not.toHaveBeenCalled();
	expect(close).not.toHaveBeenCalled();
});

it('a role without the drawer permission sees the lock tag and never kicks', async () => {
	mockPermission = false;
	const button = prepare();
	expect(icon()).toBeNull();
	expect(screen.getByTestId('movement-drawer-locked').textContent).toContain(
		'register.role_cant_open_drawer'
	);
	expect(screen.queryByTestId('movement-drawer-tag')).toBeNull();
	await confirm(button);
	expect(done).toHaveBeenCalledWith('row', 'paid_in', '10', undefined);
	expect(mockKick).not.toHaveBeenCalled();
});

it('no printer opens the drawer: no tag and no kick', async () => {
	mockPrinter = false;
	const button = prepare();
	expect(screen.queryByTestId('movement-drawer-tag')).toBeNull();
	expect(screen.queryByTestId('movement-drawer-locked')).toBeNull();
	await confirm(button);
	expect(done).toHaveBeenCalledWith('row', 'paid_in', '10', undefined);
	expect(mockKick).not.toHaveBeenCalled();
});
