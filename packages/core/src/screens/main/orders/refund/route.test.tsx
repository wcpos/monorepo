/** @jest-environment jsdom */
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import RefundRoute from '../../../../../../../apps/main/app/(app)/(drawer)/orders/(modals)/refund/[orderId]';

let mockLicense: { isPro: boolean } | undefined;
// The offline fallback's empty state reaches expo-linking (ESM) through its docs link.
jest.mock('@wcpos/components/empty-state', () => ({ EmptyState: () => null }));
jest.mock('../../../../contexts/translations', () => ({ useT: () => (key: string) => key }));
jest.mock(
	'@wcpos/core/hooks/use-app-info',
	() => ({ useAppInfo: () => ({ license: mockLicense }) }),
	{
		virtual: true,
	}
);
jest.mock(
	'@wcpos/core/screens/main/rest/lazy',
	() => ({
		loadRest: () =>
			Promise.resolve({ RefundOrderScreen: () => <div data-testid="refund-custom-amount" /> }),
	}),
	{ virtual: true }
);
jest.mock('expo-router', () => ({
	Redirect: ({ href }: { href: string }) => <a data-testid="redirect" href={href} />,
}));

describe('refund route', () => {
	it('a store without Pro lands on the Orders screen and its upgrade state, not the refund form', async () => {
		mockLicense = { isPro: false };
		render(<RefundRoute />);
		expect(screen.getByTestId('redirect').getAttribute('href')).toBe('/orders');
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(screen.queryByTestId('refund-custom-amount')).toBeNull();
	});

	it('a store whose license is not read yet is treated as without Pro, as the Orders gate does', () => {
		mockLicense = undefined;
		render(<RefundRoute />);
		expect(screen.getByTestId('redirect').getAttribute('href')).toBe('/orders');
	});

	it('a Pro store opens the refund form', async () => {
		mockLicense = { isPro: true };
		render(<RefundRoute />);
		expect(await screen.findByTestId('refund-custom-amount')).toBeTruthy();
		expect(screen.queryByTestId('redirect')).toBeNull();
	});
});
