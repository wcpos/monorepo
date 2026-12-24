/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { deriveUserCapabilities } from '../hooks/user-capabilities';
import {
	COST_FIELD,
	useWithheldFields,
	withheldFieldKeys,
	withholdGridFields,
} from './withheld-fields';

it('withholds cost when the role lacks view_woocommerce_pos_costs', () => {
	expect(withheldFieldKeys(deriveUserCapabilities([], { registry: true }).caps)).toEqual(
		new Set([COST_FIELD])
	);
});

it('withholds cost when the capability list is unknown', () => {
	expect(withheldFieldKeys(deriveUserCapabilities(undefined, { registry: true }).caps)).toEqual(
		new Set([COST_FIELD])
	);
});

it('withholds nothing when the role holds view_woocommerce_pos_costs', () => {
	expect(
		withheldFieldKeys(
			deriveUserCapabilities(['view_woocommerce_pos_costs'], { registry: true }).caps
		).size
	).toBe(0);
});

it('withholdGridFields keeps the same object when nothing is withheld', () => {
	const fields = { price: true, [COST_FIELD]: false };
	expect(withholdGridFields(fields, new Set())).toBe(fields);
	expect(withholdGridFields(fields, new Set([COST_FIELD, 'absent']))).toBe(fields);
});

it('withholdGridFields turns a withheld field off and leaves the rest', () => {
	const fields = Object.freeze({ price: true, [COST_FIELD]: true });
	expect(withholdGridFields(fields, new Set([COST_FIELD]))).toEqual({
		price: true,
		[COST_FIELD]: false,
	});
});

it('outside the provider nothing is withheld', () => {
	expect(renderHook(useWithheldFields).result.current.size).toBe(0);
});
