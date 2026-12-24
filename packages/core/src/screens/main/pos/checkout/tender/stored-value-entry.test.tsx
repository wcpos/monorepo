/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { createTestT } from '../../../../../../jest/translate';
import { StoredValueEntry } from './stored-value-entry';

const mockT = createTestT();
jest.mock('../../../../../contexts/translations', () => ({ useT: () => mockT }));
const entry = {
	sales: [],
	returnSale: jest.fn(),
	code: '123',
	checking: false,
	quote: null,
	refusal: null,
	check: jest.fn(),
	clear: jest.fn(),
	setCode: jest.fn(),
};
const format = (amount: string) => `$${amount}`;

it('taken rows list each confirmed sale', () => {
	const sale = {
		orderUuid: 'order',
		saleId: 'order:sv:0',
		state: 'confirmed' as const,
		display: 'Gift card ••••1234',
		amount: '12.00',
		balanceAfter: '0.00',
		lineId: '1',
		sentAt: '',
		body: {
			confirm_key: 'first',
			order_id: 42,
			draft_rev: 'rev',
			redeem: '12.00',
			instrument: {
				extension: 'pw',
				identifier_type: 'code' as const,
				code: '1234',
				mode: 'follow' as const,
			},
		},
	};
	const sales = [
		sale,
		{
			...sale,
			body: { ...sale.body, confirm_key: 'second' },
			display: 'Store credit',
			amount: '7.00',
		},
		{
			...sale,
			body: { ...sale.body, confirm_key: 'pending' },
			state: 'sent' as const,
			amount: null,
		},
	];
	render(<StoredValueEntry entry={{ ...entry, sales }} format={format} />);
	expect(
		screen.getAllByTestId('checkout-stored-value-taken').map((row) => row.textContent)
	).toEqual(['Gift card ••••1234: $12.00 taken', 'Store credit: $7.00 taken']);
	expect(
		screen.getByText('Still checking this code with the store. Press Pay again.')
	).toBeTruthy();
});

it('shows display, applied and balance left', () => {
	const quote = {
		kind: 'quoted' as const,
		saleId: 'sale:sv:0',
		extension: 'pw',
		code: '123',
		display: 'Gift card ••••0123',
		applied: '30.00',
		balanceAfter: '0.00',
		remaining: '19.50',
		amountDue: '49.50',
		orderRev: 'rev',
	};
	const { rerender } = render(<StoredValueEntry entry={{ ...entry, quote }} format={format} />);
	expect(screen.getByTestId('checkout-stored-value-quote').textContent).toBe(
		'Gift card ••••0123: $30.00 applied, $0.00 left'
	);
	expect(screen.queryByTestId('checkout-stored-value-refusal')).toBeNull();
	rerender(
		<StoredValueEntry
			entry={{ ...entry, quote: { ...quote, balanceAfter: null } }}
			format={format}
		/>
	);
	expect(screen.getByTestId('checkout-stored-value-quote').textContent).toBe(
		'Gift card ••••0123: $30.00 applied'
	);
});

it('shows the refusal sentence and no quote line', () => {
	const refusal = 'This gift card has expired.';
	render(<StoredValueEntry entry={{ ...entry, refusal }} format={format} />);
	expect(screen.getByTestId('checkout-stored-value-refusal').textContent).toBe(refusal);
	expect(screen.queryByTestId('checkout-stored-value-quote')).toBeNull();
});

it('check is disabled with an empty code', () => {
	render(<StoredValueEntry entry={{ ...entry, code: '' }} format={format} />);
	expect(screen.getByTestId('checkout-stored-value-check').getAttribute('aria-disabled')).toBe(
		'true'
	);
});

describe('Remove', () => {
	const sale = {
		orderUuid: 'order',
		saleId: 'order:sv:0',
		state: 'confirmed',
		display: 'Gift card',
		amount: '12.00',
		balanceAfter: '0.00',
		lineId: '1',
		sentAt: '',
		body: {
			confirm_key: 'first',
			order_id: 42,
			draft_rev: 'rev',
			redeem: '12.00',
			instrument: { extension: 'pw', identifier_type: 'code', code: '1234', mode: 'follow' },
		},
	} as const;
	it('Remove on a confirmed sale calls returnSale with its key', () => {
		const sales = [
			sale,
			{ ...sale, saleId: 'order:sv:1', body: { ...sale.body, confirm_key: 'second' } },
		];
		render(<StoredValueEntry entry={{ ...entry, sales }} format={format} />);
		const buttons = screen.getAllByTestId('checkout-stored-value-remove');
		expect(buttons.map((button) => button.textContent)).toEqual(['Remove', 'Remove']);
		fireEvent.click(buttons[1]);
		expect(entry.returnSale.mock.calls).toEqual([['second']]);
	});
	it('a sent entry shows no Remove', () => {
		render(
			<StoredValueEntry
				entry={{ ...entry, sales: [{ ...sale, state: 'sent', amount: null, lineId: null }] }}
				format={format}
			/>
		);
		expect(screen.queryByTestId('checkout-stored-value-remove')).toBeNull();
	});
});
