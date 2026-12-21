import { EventEmitter } from 'events';

import { ensureRegisterOpen, hydrateAuthenticatedPage } from '../e2e/fixtures';

import type { Page, TestInfo } from '@playwright/test';

jest.mock('@wcpos/utils/logger', () => ({ log: { info: jest.fn() } }));
jest.mock('@playwright/test', () => ({
	...jest.requireActual('@playwright/test'),
	expect: Object.assign((locator: unknown) => locator, {
		poll: (read: () => Promise<unknown>) => ({
			not: {
				toBeNull: async () => {
					expect(await read()).not.toBeNull();
				},
			},
		}),
	}),
}));

// Reset at module scope to avoid jest-expo's winter-runtime "require outside test scope" error.
jest.resetModules();

async function fakePage(name = 'Register') {
	const id = 'aa11bb22-0000-4000-8000-000000000001';
	const card = {
		or: jest.fn().mockReturnThis(),
		first: jest.fn().mockReturnThis(),
		isVisible: jest.fn().mockResolvedValue(true),
		toBeVisible: jest.fn().mockResolvedValue(undefined),
		toBeHidden: jest.fn().mockResolvedValue(undefined),
	};
	const cartReady = { toBeVisible: jest.fn().mockResolvedValue(undefined) };
	const inputValue = jest.fn().mockResolvedValue('');
	const fill = jest.fn().mockResolvedValue(undefined);
	const click = jest.fn().mockResolvedValue(undefined);
	const locators = {
		'open-register-card': card,
		'add-cart-item-menu': cartReady,
		'open-register-amount': { inputValue, fill },
		'open-register-button': { click },
		'register-bar-place': { first: () => ({ getAttribute: async () => id }) },
	};
	const events = new EventEmitter();
	const page = {
		on: events.on.bind(events),
		context: () => ({ route: jest.fn() }),
		getByTestId: (key: keyof typeof locators) => locators[key],
		locator: () => ({ first: () => ({ isVisible: async () => false }) }),
	} as unknown as Page;

	// Attach the real register recorder, stopping before hydration loads any saved state.
	const testInfo = { project: { use: {} } } as TestInfo;
	const stop = new Error('stop before boot');
	await expect(
		hydrateAuthenticatedPage(page, testInfo, { beforeBoot: jest.fn().mockRejectedValue(stop) })
	).rejects.toBe(stop);
	events.emit('response', {
		url: () => 'https://store.example/wp-json/wcpos/v2/registers',
		json: async () => [{ id, name }],
	});
	return { page, card, cartReady, inputValue, fill, click };
}

describe('ensureRegisterOpen', () => {
	it('returns false when the card goes away before the amount is read', async () => {
		const { page, card, cartReady, inputValue, fill, click } = await fakePage();
		inputValue.mockRejectedValue(new Error('amount gone'));
		card.isVisible.mockResolvedValueOnce(true).mockResolvedValue(false);

		await expect(ensureRegisterOpen(page)).resolves.toBe(false);
		expect(cartReady.toBeVisible).toHaveBeenCalledWith({ timeout: 30_000 });
		expect(fill).not.toHaveBeenCalled();
		expect(click).not.toHaveBeenCalled();
	});

	it('returns false when the card goes away before the press', async () => {
		const { page, card, cartReady, fill, click } = await fakePage();
		click.mockRejectedValue(new Error('button gone'));
		card.isVisible.mockResolvedValueOnce(true).mockResolvedValue(false);

		await expect(ensureRegisterOpen(page)).resolves.toBe(false);
		expect(cartReady.toBeVisible).toHaveBeenCalledWith({ timeout: 30_000 });
		expect(fill).toHaveBeenCalledTimes(1);
		expect(click).toHaveBeenCalledTimes(1);
	});

	it('rethrows the step error while the card is still there', async () => {
		const { page, fill, click } = await fakePage();
		const error = new Error('fill failed');
		fill.mockRejectedValue(error);

		await expect(ensureRegisterOpen(page)).rejects.toBe(error);
		expect(fill).toHaveBeenCalledTimes(1);
		expect(click).not.toHaveBeenCalled();
	});

	it('refuses a register the suite did not create', async () => {
		const { page, fill, click } = await fakePage('Front till');

		await expect(ensureRegisterOpen(page)).rejects.toThrow(
			/refusing to open a session on "Front till"/
		);
		expect(fill).not.toHaveBeenCalled();
		expect(click).not.toHaveBeenCalled();
	});

	it('returns true when this call opened the session', async () => {
		const { page, card, cartReady, fill, click } = await fakePage();

		await expect(ensureRegisterOpen(page)).resolves.toBe(true);
		expect(fill.mock.calls[0][0]).toBe('100');
		expect(click).toHaveBeenCalledTimes(1);
		expect(card.toBeHidden).toHaveBeenCalledWith({ timeout: 30_000 });
		expect(cartReady.toBeVisible).toHaveBeenCalledWith({ timeout: 30_000 });
	});

	it('gives every step its own limit', async () => {
		const { page, inputValue, fill, click } = await fakePage();
		await ensureRegisterOpen(page);

		const limits = [inputValue.mock.calls[0][0], fill.mock.calls[0][1], click.mock.calls[0][0]];
		for (const options of limits) {
			expect(options?.timeout).toBeGreaterThan(0);
			expect(options.timeout).toBeLessThanOrEqual(10_000);
		}
	});
});
