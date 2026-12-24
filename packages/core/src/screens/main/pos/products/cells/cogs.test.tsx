/** @jest-environment jsdom */
import * as React from 'react';

import { render } from '@testing-library/react';

import { COGS } from './cogs';

jest.mock('@wcpos/query', () => ({
	useRecordField: (record: { payload: object }, select: (value: { payload: object }) => unknown) =>
		select(record),
}));
jest.mock('../../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ format: (amount: number) => `£${amount.toFixed(2)}` }),
}));
jest.mock('@wcpos/components/text', () => ({ Text: 'span' }));

function renderCost(payload: object) {
	const props = { row: { original: { record: { payload } } } } as unknown as Parameters<
		typeof COGS
	>[0];
	return render(<COGS {...props} />).container;
}

it('renders nothing when the cost key is missing', () => {
	expect(renderCost({}).firstChild).toBeNull();
});

it('renders zero for a cost of zero', () => {
	expect(renderCost({ cost_of_goods_sold: { total_value: 0 } }).textContent).toBe('£0.00');
});

it('renders the cost', () => {
	expect(renderCost({ cost_of_goods_sold: { total_value: 25 } }).textContent).toBe('£25.00');
});
