/** @jest-environment jsdom */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { createTestT } from '../../../../../../jest/translate';
import { StoredValueEntry } from './stored-value-entry';

const mockT = createTestT();
jest.mock('../../../../../contexts/translations', () => ({ useT: () => mockT }));
const entry = {
	code: '123',
	checking: false,
	quote: null,
	refusal: null,
	check: jest.fn(),
	clear: jest.fn(),
	setCode: jest.fn(),
};
const format = (amount: string) => `$${amount}`;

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
