/** @jest-environment jsdom */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { reset, state, tableTree } from './test-fixture';
import { COST_FIELD, WithheldFieldsContext } from '../../contexts/withheld-fields';

beforeEach(() => {
	reset();
	state.columns.push({ key: COST_FIELD, show: true, width: 80 });
});

it('a withheld column is gone from the table and its header', () => {
	render(
		<WithheldFieldsContext.Provider value={new Set([COST_FIELD])}>
			{tableTree()}
		</WithheldFieldsContext.Provider>
	);
	expect(screen.getByTestId('cell-price')).toBeTruthy();
	expect(screen.queryByText(COST_FIELD)).toBeNull();
	expect(screen.queryByTestId(`cell-${COST_FIELD}`)).toBeNull();
});

it('every column shows when nothing is withheld', () => {
	render(tableTree());
	for (const { key } of state.columns) {
		expect(screen.getByTestId(`cell-${key}`)).toBeTruthy();
	}
	expect(screen.getAllByText(COST_FIELD)).toHaveLength(2);
});
