/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import { Cashier } from './cashier';

jest.mock('@wcpos/components/chip', () => ({
	Chip: ({
		label,
		readOnly,
		onPress,
	}: {
		label: string;
		readOnly?: boolean;
		onPress?: () => void;
	}) => (
		<button
			data-testid="cashier-pill"
			data-readonly={String(!!readOnly)}
			type="button"
			onClick={onPress}
		>
			{label}
		</button>
	),
}));

let mockCanViewOthers = true;
jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ caps: { canViewOthersSales: mockCanViewOthers } }),
}));
beforeEach(() => {
	mockCanViewOthers = true;
});

jest.mock('@wcpos/query', () => ({
	useRecordField: (record: unknown, select: (value: unknown) => unknown) => select(record),
}));

jest.mock('../../hooks/use-cashier-label', () => ({
	useCashierLabel: (id: unknown) => ({
		id,
		label: id === undefined ? '' : `cashier-${id}`,
	}),
}));

function cellProps(metaData: { key?: string; value?: unknown }[]) {
	return {
		row: {
			original: { document: {}, record: { payload: { meta_data: metaData } } },
		},
		table: { options: { meta: { actions: { setFilter: jest.fn() } } } },
	} as unknown as React.ComponentProps<typeof Cashier>;
}

describe('Cashier cell', () => {
	it('renders the cashier resolved from _pos_user meta', () => {
		render(<Cashier {...cellProps([{ key: '_pos_user', value: '7' }])} />);

		expect(screen.getByTestId('cashier-pill').textContent).toBe('cashier-7');
	});

	it('reads the replacement row record', () => {
		const { rerender } = render(<Cashier {...cellProps([{ key: '_pos_user', value: '7' }])} />);
		rerender(<Cashier {...cellProps([{ key: '_pos_user', value: '9' }])} />);

		expect(screen.getByTestId('cashier-pill').textContent).toBe('cashier-9');
	});

	it('renders nothing for an order with no cashier', () => {
		render(<Cashier {...cellProps([])} />);

		expect(screen.queryByTestId('cashier-pill')).toBeNull();
	});

	it('a cashier with every permission filters by the cell’s cashier on press', () => {
		const props = cellProps([{ key: '_pos_user', value: '7' }]);
		render(<Cashier {...props} />);

		fireEvent.click(screen.getByTestId('cashier-pill'));

		expect(props.table.options.meta?.actions?.setFilter).toHaveBeenCalledWith('cashier', '7');
	});

	it('a scoped cashier sees the cashier’s name read-only, with no filter on press', () => {
		mockCanViewOthers = false;
		const props = cellProps([{ key: '_pos_user', value: '7' }]);
		render(<Cashier {...props} />);

		const chip = screen.getByTestId('cashier-pill');
		expect(chip.textContent).toBe('cashier-7');
		expect(chip.getAttribute('data-readonly')).toBe('true');
		fireEvent.click(chip);
		expect(props.table.options.meta?.actions?.setFilter).not.toHaveBeenCalled();
	});
});
