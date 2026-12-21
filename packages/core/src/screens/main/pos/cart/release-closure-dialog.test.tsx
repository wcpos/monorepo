/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { ReleaseItem } from '@wcpos/query/register-session';

import { ReleaseClosureDialog } from './release-closure-dialog';

jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ format: (value: number) => '$' + value.toFixed(2) }),
}));
jest.mock('@wcpos/components/text', () => ({ Text: jest.requireActual('react-native').Text }));
jest.mock('@wcpos/components/alert-dialog', () => {
	const shell = ({ children }: React.PropsWithChildren) => <div>{children}</div>;
	return {
		AlertDialog: shell,
		AlertDialogContent: shell,
		AlertDialogTitle: shell,
		AlertDialogHeader: shell,
		AlertDialogDescription: shell,
		AlertDialogFooter: jest.requireActual('../../../../../jest/footer.test-utils')
			.AlertDialogFooter,
	};
});

const payment: ReleaseItem = {
	command_id: 'cash',
	payment_id: 'cash',
	kind: 'payment',
	order_uuid: 'order',
	order_number: 'N',
	amount: '1.09',
	currency: 'USD',
	counted: false,
};
const items: ReleaseItem[] = [
	payment,
	{ ...payment, command_id: 'card', payment_id: 'card', amount: '2', counted: true },
	{ ...payment, command_id: 'void', kind: 'change', order_number: '23' },
	{ ...payment, command_id: 'close', payment_id: null, kind: 'change', amount: null },
	{
		...payment,
		command_id: 'command-24',
		payment_id: 'payment-24',
		order_number: '24',
		amount: null,
		counted: false,
	},
	{
		...payment,
		command_id: 'command-25',
		payment_id: 'payment-25',
		order_number: '25',
		amount: null,
		counted: true,
	},
];

it('shows what each order will count and lets the manager keep waiting', () => {
	const releaseClosure = jest.fn();
	const onClose = jest.fn();
	render(
		<ReleaseClosureDialog
			id="s1"
			n={4}
			items={items}
			releaseClosure={releaseClosure}
			onClose={onClose}
		/>
	);
	screen.getByText('Release closure 4?');
	screen.getByText('Order N: the store has not confirmed a payment of $1.09. It is left out.');
	screen.getByText('Order N: the store has the payment of $2.00. It is counted.');
	screen.getByText(
		'Order 23: a change to a payment of $1.09 has no answer. The figures use the order as the till has it.'
	);
	screen.getByText(
		'Order N: a change has no answer. The figures use the order as the till has it.'
	);
	screen.getByText(
		'Order 24: the store has not confirmed a payment whose amount the till does not have. It is left out.'
	);
	screen.getByText('Order 25: the store has the payment. It is counted.');
	expect(releaseClosure).not.toHaveBeenCalled();
	const cancel = screen.getByTestId('release-closure-cancel');
	expect(cancel.textContent).toBe('Keep waiting');
	fireEvent.click(cancel);
	expect(onClose).toHaveBeenCalledTimes(1);
	expect(releaseClosure).not.toHaveBeenCalled();
});

it('confirms once with the items shown and waits for release before closing', async () => {
	let finish!: () => void;
	const releaseClosure = jest.fn(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			})
	);
	const onClose = jest.fn();
	render(
		<ReleaseClosureDialog
			id="s1"
			n={4}
			items={items}
			releaseClosure={releaseClosure}
			onClose={onClose}
		/>
	);
	const button = screen.getByTestId('release-closure-confirm') as HTMLButtonElement;
	expect(button.dataset.variant).toBe('destructive');
	fireEvent.click(button);
	expect(button.disabled).toBe(true);
	fireEvent.click(button);
	expect(releaseClosure).toHaveBeenCalledTimes(1);
	expect(releaseClosure).toHaveBeenCalledWith('s1', items);
	expect(onClose).not.toHaveBeenCalled();
	finish();
	await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});
