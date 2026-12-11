import { createInstance } from 'i18next';

import en from '../../../contexts/translations/locales/en/core.json';
import { RxDBBackend } from '../../../contexts/translations/rxdb-backend';
import { translateErrorAction } from './generated/error-actions.generated';
import { translateErrorSummary } from './generated/error-summaries.generated';
import { translateEventTitle } from './generated/event-titles.generated';

/**
 * What an English till's Logs list shows for a cash payment's rows.
 *
 * An English store runs a WordPress locale such as `en_US`, so the app fetches
 * the pinned wcpos/translations bundle for it, and only a key that bundle lacks
 * falls back to the bundled `en` catalogue. The 2026.12.2 en_US and en_GB
 * bundles carry the old PAYMENT201 summary and action under their unrevised
 * keys and carry no `payment_cancelled` title. This fixture is those entries,
 * so the i18next instance below, configured as the app's translation provider
 * configures it, resolves what a till renders.
 */
const PINNED_ENGLISH_OVERRIDES = {
	'health.logs.error_summary.PAYMENT201':
		'WCPOS could not confirm whether the terminal charged the payment.',
	'health.logs.error_action.PAYMENT201':
		'Check the terminal and provider dashboard before re-charging.',
};

global.fetch = jest.fn(async () => ({
	ok: true,
	json: async () => PINNED_ENGLISH_OVERRIDES,
})) as unknown as typeof fetch;

async function englishTill() {
	const instance = createInstance();
	await instance.use(RxDBBackend).init({
		lng: 'en_US',
		fallbackLng: 'en',
		load: 'currentOnly',
		partialBundledLanguages: true,
		ns: ['core'],
		defaultNS: 'core',
		resources: { en: { core: en } },
		keySeparator: false,
		nsSeparator: false,
		backend: {
			version: '2026.12.2',
			rolling: false,
			cache: { get: () => undefined, set: () => undefined },
		},
	});
	expect(global.fetch).toHaveBeenCalled();
	return (key: string) => instance.t(key);
}

describe('payment log copy on an English till', () => {
	it('titles a cancelled payment without naming a method', async () => {
		const t = await englishTill();
		expect(translateEventTitle(t, 'payment.cancelled')).toBe('Cashier cancelled a payment');
	});

	it('shows the PAYMENT201 copy that holds for any method, not the pinned bundle', async () => {
		const t = await englishTill();
		expect(translateErrorSummary(t, 'PAYMENT201')).toBe(
			'WCPOS could not confirm whether the payment went through.'
		);
		expect(translateErrorAction(t, 'PAYMENT201')).toBe(
			'Do not take the payment again until you know whether it went through.'
		);
	});
});
