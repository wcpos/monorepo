/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';

import { useUserCapabilities } from './use-user-capabilities';

let mockVersion: string | undefined;
const mockCapabilities = ['manage_woocommerce', 'manage_woocommerce_pos'];

jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));
jest.mock('../../../contexts/app-state', () => ({
	useAppState: () => ({
		site: { wcpos_version: mockVersion },
		wpCredentials: { capabilities: mockCapabilities },
	}),
}));

it.each([
	['2.0.8', true],
	['2.1.0', false],
])('on plugin %s, an administrator without the cost capability sees cost: %s', (version, cost) => {
	mockVersion = version;
	const { caps } = renderHook(() => useUserCapabilities()).result.current;
	expect(caps.canViewCosts).toBe(cost);
	// The same list holds no view_woocommerce_pos_customer_details either (roadmap#633).
	expect(caps.canViewCustomerDetails).toBe(cost);
});

it.each([
	['2.0.8', true],
	['2.1.0', false],
])('on plugin %s, an administrator sees other cashiers’ sales: %s', (version, others) => {
	mockVersion = version;
	expect(renderHook(() => useUserCapabilities()).result.current.caps.canViewOthersSales).toBe(
		others
	);
});
