import en from './translations/locales/en/core.json';
import { createMerchantToast, resolveMerchantToastText } from './merchant-toast';

const catalogue = en as Record<string, string>;
const t = (key: string) => catalogue[key] ?? key;

const DEV_MESSAGE = 'Failed to save site data: request timed out';

describe('resolveMerchantToastText', () => {
	it('gives an explicit title precedence and keeps the code’s action hint as the description', () => {
		// "Checkout failed" alone told the cashier nothing about what to do next.
		expect(
			resolveMerchantToastText(t, {
				explicitTitle: 'Could not save the site.',
				errorCode: 'AUTH301',
				logMessage: DEV_MESSAGE,
			})
		).toEqual({
			title: 'Could not save the site.',
			description: catalogue['health.logs.error_action.AUTH301'],
		});
	});

	it('shows an explicit title alone when there is no code', () => {
		expect(
			resolveMerchantToastText(t, { explicitTitle: 'Already resolved.', logMessage: DEV_MESSAGE })
		).toEqual({ title: 'Already resolved.' });
	});

	it('lets the call site’s own second sentence outrank the action hint', () => {
		const show = jest.fn();

		createMerchantToast(
			t,
			show
		)({
			type: 'warning',
			title: 'Offline',
			description: 'Reconnect, then try again.',
			merchantCopy: { explicitTitle: 'Offline', errorCode: 'SYNC121', logMessage: DEV_MESSAGE },
		});

		expect(show).toHaveBeenCalledWith({
			type: 'warning',
			title: 'Offline',
			description: 'Reconnect, then try again.',
		});
	});

	it('resolves a coded call to the catalogue’s translated summary and action', () => {
		expect(resolveMerchantToastText(t, { errorCode: 'SYNC111', logMessage: DEV_MESSAGE })).toEqual({
			title: catalogue['health.logs.error_summary.SYNC111'],
			description: catalogue['health.logs.error_action.SYNC111'],
		});
	});

	it('uses the log message only when there is no code', () => {
		expect(resolveMerchantToastText(t, { logMessage: DEV_MESSAGE })).toEqual({
			title: DEV_MESSAGE,
		});
	});

	it('uses the log message rather than showing an unresolved i18n key', () => {
		// i18next returns the KEY for a missing string. A cashier reading
		// "health.logs.error_summary.SYNC111" is worse off than before the fix.
		const missing = (key: string) => key;

		expect(
			resolveMerchantToastText(missing, { errorCode: 'SYNC111', logMessage: DEV_MESSAGE })
		).toEqual({ title: DEV_MESSAGE });
	});

	it('ignores a code that is not in the catalogue', () => {
		expect(
			resolveMerchantToastText(t, { errorCode: 'NOT_A_CODE', logMessage: DEV_MESSAGE })
		).toEqual({ title: DEV_MESSAGE });
	});
});

describe('createMerchantToast', () => {
	const german = (key: string) => (key === 'settings.card_readers.help' ? 'Hilfe' : t(key));

	it('translates the logger’s help label and keeps the click handler', () => {
		const show = jest.fn();
		const onClick = jest.fn();

		createMerchantToast(
			german,
			show
		)({
			action: { label: 'Help', onClick },
			merchantCopy: { errorCode: 'SYNC111', logMessage: DEV_MESSAGE, helpAction: true },
		});

		expect(show.mock.calls[0][0].action).toEqual({ label: 'Hilfe', onClick });
	});

	it('keeps a custom action labelled Help', () => {
		const show = jest.fn();
		const onClick = jest.fn();

		createMerchantToast(
			german,
			show
		)({
			action: { label: 'Help', onClick },
			merchantCopy: { errorCode: 'SYNC111', logMessage: DEV_MESSAGE },
		});

		expect(show.mock.calls[0][0].action).toEqual({ label: 'Help', onClick });
	});

	it('keeps the original help label when the translation is missing', () => {
		const show = jest.fn();
		const missing = (key: string) => key;

		createMerchantToast(
			missing,
			show
		)({
			action: { label: 'Help', onClick: jest.fn() },
			merchantCopy: { errorCode: 'SYNC111', logMessage: DEV_MESSAGE, helpAction: true },
		});

		expect(show.mock.calls[0][0].action.label).toBe('Help');
	});

	it('strips the seam field and keeps every other toast option', () => {
		const show = jest.fn();

		const showToast = createMerchantToast(t, show);

		showToast({
			type: 'error',
			testId: 'toast-SYNC111',
			closeButton: true,
			title: DEV_MESSAGE,
			merchantCopy: { errorCode: 'SYNC111', logMessage: DEV_MESSAGE },
		});

		expect(show).toHaveBeenCalledWith({
			type: 'error',
			testId: 'toast-SYNC111',
			closeButton: true,
			title: catalogue['health.logs.error_summary.SYNC111'],
			description: catalogue['health.logs.error_action.SYNC111'],
		});
	});

	it('keeps an explicit empty second line over a known code’s action hint', () => {
		// "Nothing was taken" under PAYMENT999's "confirm whether it went through" contradicted itself.
		const show = jest.fn();
		const title = catalogue['pos_checkout.payment_not_recorded'];

		createMerchantToast(
			t,
			show
		)({
			type: 'error',
			title,
			description: '',
			merchantCopy: { explicitTitle: title, errorCode: 'PAYMENT999', logMessage: title },
		});

		expect(catalogue['health.logs.error_action.PAYMENT999']).toBeTruthy();
		expect(show).toHaveBeenCalledWith({ type: 'error', title, description: '' });
	});

	it.each([
		['keeps the store’s reason', { description: 'Nicht erlaubt.' }, 'Nicht erlaubt.'],
		['shows the translated next step', {}, 'Bitte erneut ändern.'],
	])('translates the SYNC202 title and %s', (_case, callerCopy, description) => {
		const show = jest.fn();
		const translated: Record<string, string> = {
			'health.logs.error_summary.SYNC202': 'Änderung abgelehnt.',
			'health.logs.error_action.SYNC202': 'Bitte erneut ändern.',
		};

		createMerchantToast(
			(key) => translated[key] ?? key,
			show
		)({
			title: DEV_MESSAGE,
			...callerCopy,
			merchantCopy: { errorCode: 'SYNC202', logMessage: DEV_MESSAGE },
		});

		expect(show).toHaveBeenCalledWith({ title: 'Änderung abgelehnt.', description });
	});

	it('passes a config with no seam field straight through', () => {
		const show = jest.fn();
		const config = { type: 'success', title: 'Order saved' };

		createMerchantToast(t, show)(config);

		expect(show).toHaveBeenCalledWith(config);
	});
});
