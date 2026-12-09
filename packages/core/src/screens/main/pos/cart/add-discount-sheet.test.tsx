/**
 * @jest-environment jsdom
 */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { AddDiscountSheet } from './add-discount-sheet';

const allCaps = (value: boolean) => ({ canApplyDiscounts: value, canApplyCoupons: value });
let mockCaps: Record<string, boolean> = allCaps(true);

jest.mock('../../hooks/use-user-capabilities', () => ({
	useUserCapabilities: () => ({ known: true, caps: mockCaps }),
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => (key: string) => key,
}));
jest.mock('@wcpos/components/dialog', () => ({
	DialogHeader: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	DialogTitle: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('@wcpos/components/error-boundary', () => ({
	ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('./add-coupon', () => ({
	AddCoupon: () => <div data-testid="add-coupon-combobox" />,
}));
jest.mock('./add-discount', () => ({
	AddDiscount: () => <button data-testid="add-discount-submit" />,
}));

beforeEach(() => {
	mockCaps = allCaps(true);
});

describe('action permissions (roadmap#627)', () => {
	it('with discounts only, the sheet opens on Quick with no kind switch', () => {
		mockCaps = { ...allCaps(true), canApplyCoupons: false };
		render(<AddDiscountSheet onNewCoupon={jest.fn()} />);
		expect(screen.queryByTestId('add-discount-kind')).toBeNull();
		expect(screen.getByTestId('add-discount-submit')).toBeTruthy();
		expect(screen.queryByTestId('add-coupon-combobox')).toBeNull();
	});

	it('with coupons only, the sheet opens on Coupon with no kind switch', () => {
		mockCaps = { ...allCaps(true), canApplyDiscounts: false };
		render(<AddDiscountSheet onNewCoupon={jest.fn()} />);
		expect(screen.queryByTestId('add-discount-kind')).toBeNull();
		expect(screen.getByTestId('add-coupon-combobox')).toBeTruthy();
		expect(screen.queryByTestId('add-discount-submit')).toBeNull();
	});

	it('with both, the kind switch is there', () => {
		render(<AddDiscountSheet onNewCoupon={jest.fn()} />);
		expect(screen.getByTestId('add-discount-kind')).toBeTruthy();
		expect(screen.getByTestId('add-discount-submit')).toBeTruthy();
	});
});
