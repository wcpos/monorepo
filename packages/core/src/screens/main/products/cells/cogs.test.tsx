/** @jest-environment jsdom */
import * as React from 'react';

import { render } from '@testing-library/react';

import { COGS } from './cogs';

jest.mock('@wcpos/query', () => ({
	useRecordField: (record: { payload: object }, select: (value: { payload: object }) => unknown) =>
		select(record),
}));
jest.mock('../../contexts/pro-access', () => ({ useProAccess: () => ({ readOnly: false }) }));
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: { canEditProducts: true } }),
}));
jest.mock('../../components/capability-tooltip', () => ({
	CapabilityTooltip: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../components/amount-field', () => ({
	AmountField: ({ value }: { value: number }) => <input defaultValue={value} />,
}));

function renderCost(payload: object) {
	const props = {
		row: { original: { record: { payload } } },
		table: { options: {} },
	} as unknown as Parameters<typeof COGS>[0];
	return render(<COGS {...props} />);
}

it('renders nothing when the cost key is missing', () => {
	expect(renderCost({}).container.firstChild).toBeNull();
});

it('renders the editor when the cost key is present', () => {
	expect(renderCost({ cost_of_goods_sold: null }).getByDisplayValue('0')).toBeTruthy();
});
