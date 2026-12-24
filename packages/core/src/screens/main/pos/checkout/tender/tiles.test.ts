import type { PaymentMethodDescriptor } from '@wcpos/order-math';

import { registerDriver } from '../../../../../services/payment-drivers/registry';
import { createSimulatedDriver } from '../../../../../services/payment-drivers/simulated-driver';
import { method as deviceMethod } from '../payments/device/fixtures.test-utils';
import { storedValueMethod } from '../payments/stored-value/method';
import { driverReady } from './use-driver-status';
import {
	buildTenderTiles,
	initialReaderId,
	legacyPaymentMethods,
	selectableReaders,
} from './tiles';

jest.mock('../../../../../contexts/translations', () => ({ useT: jest.fn() }));

type MethodPartial = Omit<Partial<PaymentMethodDescriptor>, 'capture' | 'capabilities'> & {
	capture?: Partial<PaymentMethodDescriptor['capture']>;
	capabilities?: Partial<PaymentMethodDescriptor['capabilities']>;
};

function makeMethod(partial: MethodPartial = {}): PaymentMethodDescriptor {
	const base = {
		schema: 1,
		id: 'cash',
		title: 'Cash',
		kind: 'cash',
		pos_enabled: true,
		order: 1,
		capture: { mode: 'manual', provider: null, hardware: null, webview_available: false },
		capabilities: {
			amount: { partial: true },
			change: true,
			refunds: { via: 'manual', partial: true },
			tips: 'none',
			offline: 'record',
			void: false,
		},
		defaults: { order_status: 'completed', rounding: null, open_drawer: true },
		provider_data: {},
	} satisfies PaymentMethodDescriptor;

	return {
		...base,
		...partial,
		capture: { ...base.capture, ...partial.capture },
		capabilities: { ...base.capabilities, ...partial.capabilities },
	};
}

describe('buildTenderTiles', () => {
	it("the till's stored-value tile is enabled online", () => {
		const [tile] = buildTenderTiles([storedValueMethod('Gift card')], {
			online: true,
			storedValue: true,
		});
		expect(tile).toMatchObject({
			disabled: false,
			reason: null,
			worksOffline: false,
			settlesLater: false,
		});
	});

	it('the stored-value tile is disabled offline', () => {
		const [tile] = buildTenderTiles([storedValueMethod('Gift card')], {
			online: false,
			storedValue: true,
		});
		expect(tile).toMatchObject({
			disabled: true,
			reason: 'stored_value_offline',
			worksOffline: false,
			settlesLater: false,
		});
	});

	it('a store-sent wcpos_stored_value descriptor stays no_driver without a contract', () => {
		const [tile] = buildTenderTiles([storedValueMethod('Store title')], { online: true });
		expect(tile).toMatchObject({ disabled: true, reason: 'no_driver' });
	});

	it('drops disabled and webview methods from the payment grid', () => {
		const methods = [
			makeMethod({ id: 'cash' }),
			makeMethod({ id: 'disabled', pos_enabled: false }),
			makeMethod({ id: 'legacy', capture: { mode: 'webview' } }),
		];

		expect(buildTenderTiles(methods, { online: true }).map((tile) => tile.method.id)).toEqual([
			'cash',
		]);
	});

	it('sorts by order and breaks ties by title without mutating the input', () => {
		const methods = [
			makeMethod({ id: 'zulu', title: 'Zulu', order: 2 }),
			makeMethod({ id: 'beta', title: 'Beta', order: 1 }),
			makeMethod({ id: 'alpha', title: 'Alpha', order: 1 }),
		];

		expect(buildTenderTiles(methods, { online: true }).map((tile) => tile.method.id)).toEqual([
			'alpha',
			'beta',
			'zulu',
		]);
		expect(methods.map((method) => method.id)).toEqual(['zulu', 'beta', 'alpha']);
	});

	it('reports unsupported mode before offline when both apply', () => {
		const [tile] = buildTenderTiles(
			[
				makeMethod({
					capture: { mode: 'future_mode' },
					capabilities: { offline: 'none' },
				}),
			],
			{ online: false }
		);

		expect(tile).toMatchObject({ disabled: true, reason: 'unsupported_mode' });
	});

	it.each(['device', 'stored_value'] as const)(
		'disables the known %s mode because its driver has not shipped',
		(mode) => {
			const [tile] = buildTenderTiles(
				[makeMethod({ capture: { mode }, capabilities: { offline: 'none' } })],
				{ online: false }
			);

			expect(tile).toMatchObject({ disabled: true, reason: 'no_driver' });
		}
	);

	it('disables a manual online-only method while the till is offline', () => {
		const [tile] = buildTenderTiles([makeMethod({ capabilities: { offline: 'none' } })], {
			online: false,
		});

		expect(tile).toMatchObject({
			disabled: true,
			reason: 'offline',
			worksOffline: false,
			settlesLater: false,
		});
	});

	it('enables a manual method online and flags recordable offline methods', () => {
		const [onlineOnly] = buildTenderTiles([makeMethod({ capabilities: { offline: 'none' } })], {
			online: true,
		});
		const [recordable] = buildTenderTiles([makeMethod()], { online: true });

		expect(onlineOnly).toMatchObject({ disabled: false, reason: null, worksOffline: false });
		expect(recordable).toMatchObject({ disabled: false, reason: null, worksOffline: true });
	});

	// ADR 0040 §offline: the tender passes `online: false` for an offline till and for a queued-offline
	// save alike (use-tender-flow), so one rule covers both. Decided 1 rule 2: `record` journals.
	it('offline and queued-offline orders keep a manual record tile and disable the device tile', () => {
		registerDriver(createSimulatedDriver());
		const tiles = buildTenderTiles([makeMethod(), deviceMethod], { online: false });
		expect(tiles.map(({ disabled, reason }) => ({ disabled, reason }))).toEqual([
			{ disabled: false, reason: null },
			{ disabled: true, reason: 'offline' },
		]);
	});
});

// ADR 0040 Decided 1 rule 2: `capabilities.offline` decides; rule 1: the tile says it settles later.
describe('offline tenders', () => {
	it("a manual record-capable tile is enabled offline and settlesLater; device, gateway, server and offline:'none' stay offline", () => {
		registerDriver(createSimulatedDriver());
		const methods = [
			makeMethod({ id: 'cash' }),
			makeMethod({ id: 'online-only', order: 2, capabilities: { offline: 'none' } }),
			{ ...deviceMethod, order: 3 },
			makeMethod({ id: 'invoice', order: 4, capture: { mode: 'gateway' } }),
			{ ...server, id: 'terminal', order: 5 },
		];
		const tiles = buildTenderTiles(methods, { online: false });
		expect(
			tiles.map(({ method, disabled, reason, settlesLater }) => [
				method.id,
				disabled,
				reason,
				settlesLater,
			])
		).toEqual([
			['cash', false, null, true],
			['online-only', true, 'offline', false],
			[deviceMethod.id, true, 'offline', false],
			['invoice', true, 'offline', false],
			['terminal', true, 'offline', false],
		]);
	});

	it('an order the store has never seen is not offered offline: no route for the record', () => {
		const [offline] = buildTenderTiles([makeMethod()], { online: false, hasServerId: false });
		expect(offline).toMatchObject({ disabled: true, reason: 'offline', settlesLater: false });
		const [online] = buildTenderTiles([makeMethod()], { online: true, hasServerId: false });
		expect(online).toMatchObject({ disabled: false, reason: null });
	});

	it('settlesLater only offline, enabled and record', () => {
		const [online] = buildTenderTiles([makeMethod()], { online: true });
		expect(online).toMatchObject({ disabled: false, worksOffline: true, settlesLater: false });
		const [offline] = buildTenderTiles([makeMethod()], { online: false });
		expect(offline).toMatchObject({ disabled: false, reason: null, settlesLater: true });
	});
});

describe('legacyPaymentMethods', () => {
	it('returns enabled webview modes and methods with a webview fallback in tile sort order', () => {
		const methods = [
			makeMethod({ id: 'hidden', pos_enabled: false, capture: { mode: 'webview' } }),
			makeMethod({ id: 'plain', title: 'Plain', order: 1 }),
			makeMethod({
				id: 'fallback-zulu',
				title: 'Zulu',
				order: 2,
				capture: { mode: 'manual', webview_available: true },
			}),
			makeMethod({ id: 'webview', title: 'Alpha', order: 2, capture: { mode: 'webview' } }),
		];

		expect(legacyPaymentMethods(methods).map((method) => method.id)).toEqual([
			'webview',
			'fallback-zulu',
		]);
	});
});

const server = makeMethod({
	capture: {
		mode: 'server',
		hardware: {
			discovery: 'server',
			readers: [
				{ id: 'a', label: 'Front', status: 'online', default: true },
				{ id: 'b', label: 'Back', status: 'offline', default: false },
			],
			default_reader: 'a',
			lock_to_default: false,
		},
	},
});
const held = new Map([['a', { orderUuid: 'other', orderNumber: '123' }]]);
it.each([
	[false, new Map(), 'offline'],
	[true, held, { type: 'reader_in_use', number: '123' }],
	[true, new Map(), null],
])('server availability (%s)', (online, readersInUse, reason) => {
	expect(
		buildTenderTiles([server], { online, readersInUse, currentOrderUuid: 'mine' })[0].reason
	).toEqual(reason);
});
it('has no readers when the locked default is offline', () => {
	const method = makeMethod({
		capture: {
			mode: 'server',
			hardware: {
				discovery: 'server',
				readers: [{ id: 'a', label: 'Front', status: 'online', default: false }],
				default_reader: 'b',
				lock_to_default: true,
			},
		},
	});
	expect(buildTenderTiles([method], { online: true })[0].reason).toBe('no_readers');
	expect(selectableReaders(method)).toMatchObject({ readers: [], lockToDefault: true });
});
it('drops offline readers and marks only other orders as busy', () => {
	expect(selectableReaders(server, held, 'mine')).toMatchObject({
		lockToDefault: false,
		readers: [{ id: 'a', label: 'Front', isDefault: true, inUseBy: '123' }],
	});
	expect(selectableReaders(server, held, 'other').readers[0].inUseBy).toBeNull();
	expect(
		buildTenderTiles([server], { online: true, readersInUse: held, currentOrderUuid: 'other' })[0]
			.disabled
	).toBe(false);
	expect(selectableReaders(makeMethod()).readers).toEqual([]);
});

// A secondary connection becomes a row with the native slice (wcpos/roadmap#113).
it('reads no cloud readers from a server entry in modes while the device is primary', () => {
	const mixed = makeMethod({
		capture: {
			...deviceMethod.capture,
			modes: [
				{
					mode: 'device',
					provider: deviceMethod.capture.provider,
					hardware: deviceMethod.capture.hardware,
				},
				{ mode: 'server', provider: 'stripe', hardware: server.capture.hardware },
			],
		},
	});
	expect(selectableReaders(mixed)).toMatchObject({ lockToDefault: false, readers: [] });
	// No server entry, no cloud readers: the device's own hardware is never read as readers.
	expect(selectableReaders(deviceMethod).readers).toEqual([]);
});

describe('initialReaderId', () => {
	const a = { id: 'a', label: 'Front', isDefault: true, inUseBy: null };
	const b = { id: 'b', label: 'Back', isDefault: false, inUseBy: null };
	it.each([
		['lock wins', [a, b], true, 'b', false, 'a'],
		['remembered beats default', [a, b], false, 'b', false, 'b'],
		['absent remembered', [a, b], false, 'gone', false, 'a'],
		['busy remembered', [a, { ...b, inUseBy: '42' }], false, 'b', false, 'a'],
		['default only', [a, b], false, null, false, 'a'],
		["the store's only reader needs no choice", [b], false, null, true, 'b'],
		["the store's only reader, memory not loaded yet", [b], false, null, true, 'b'],
		["the store's only reader is busy", [{ ...b, inUseBy: '42' }], false, null, true, null],
		[
			'busy default is no fallback to another',
			[{ ...a, inUseBy: '42' }, b],
			false,
			null,
			false,
			null,
		],
		['remembered reader offline, one other online', [b], false, 'gone', false, null],
		[
			'two usable, no default, nothing remembered',
			[b, { ...b, id: 'c' }],
			false,
			null,
			false,
			null,
		],
		['no readers', [], false, 'b', false, null],
	] as const)('%s', (_label, readers, locked, remembered, only, expected) => {
		expect(initialReaderId(readers, locked, remembered, only)).toBe(expected);
	});
});

describe('device tiles', () => {
	const driver = createSimulatedDriver();
	const device = deviceMethod;
	beforeEach(() => registerDriver(driver));
	// Offline tenders do not queue (ADR 0040 §offline): a reader tile is refused offline on every
	// transport, the descriptor's `offline: queue` included.
	it('enables a registered available driver online and refuses it offline on every transport', () => {
		expect(buildTenderTiles([device], { online: true })[0]).toMatchObject({ disabled: false });
		expect(buildTenderTiles([device], { online: false })[0]).toMatchObject({
			disabled: true,
			reason: 'offline',
		});
		expect(
			buildTenderTiles([device], { online: false, transports: { [device.id]: 'tap_to_pay' } })[0]
		).toMatchObject({ disabled: true, reason: 'offline' });
	});
	it.each(['web', 'permission', 'bluetooth_off', 'not_logged_in', 'unsupported'] as const)(
		'explains unavailable %s',
		(reason) => {
			registerDriver({ ...driver, availability: () => ({ available: false, reason }) });
			expect(buildTenderTiles([device], { online: true })[0].reason).toBe(
				reason === 'unsupported' ? 'no_driver' : `driver_${reason}`
			);
		}
	);
	it('reserves the driver across methods and orders', () => {
		const readersInUse = new Map([['device:simulated', { orderUuid: 'other', orderNumber: '99' }]]);
		expect(
			buildTenderTiles([{ ...device, id: 'second-method' }], {
				online: true,
				readersInUse,
				currentOrderUuid: 'mine',
			})[0].reason
		).toEqual({ type: 'reader_in_use', number: '99' });
		expect(
			buildTenderTiles([device], { online: true, readersInUse, currentOrderUuid: 'other' })[0]
				.disabled
		).toBe(false);
	});
});
it('allows SDK login setup without making a logged-out reader ready for payment', () => {
	const driver = createSimulatedDriver();
	registerDriver({
		...driver,
		capabilities: { ...driver.capabilities, discovery: 'sdk_ui' },
		availability: () => ({ available: false, reason: 'not_logged_in' }),
	});
	expect(buildTenderTiles([deviceMethod], { online: true })[0].disabled).toBe(false);
	expect(driverReady(deviceMethod, 'bluetooth')).toBe(false);
	const readersInUse = new Map([['device:simulated', { orderUuid: 'other', orderNumber: '99' }]]);
	expect(
		buildTenderTiles([deviceMethod], { online: true, readersInUse, currentOrderUuid: 'mine' })[0]
			.reason
	).toEqual({ type: 'reader_in_use', number: '99' });
});

describe('gateway capture mode (contract 1.2)', () => {
	const invoice = makeMethod({
		id: 'wcpos_email_invoice',
		title: 'Email Invoice',
		kind: 'other',
		order: 5,
		capture: { mode: 'gateway', webview_available: true },
		capabilities: { amount: { partial: false }, change: false, offline: 'none' },
		fields: { schema: 1, verb: { kind: 'send', label: 'Send invoice' }, components: [] },
	});
	it('is a pill online with no live leg, offline it needs a connection', () => {
		expect(buildTenderTiles([invoice], { online: true })[0]).toMatchObject({
			disabled: false,
			reason: null,
		});
		expect(buildTenderTiles([invoice], { online: false })[0].reason).toBe('offline');
	});
	it('cannot be one leg beside money already held', () => {
		expect(buildTenderTiles([invoice], { online: true, hasLiveLeg: true })[0].reason).toBe(
			'not_with_split'
		);
	});
	it('a fields schema this build does not know disables the pill and keeps the Legacy tab', () => {
		const newer = { ...invoice, fields: { ...invoice.fields!, schema: 2 } };
		expect(buildTenderTiles([newer], { online: true })[0].reason).toBe('unsupported_fields');
		expect(legacyPaymentMethods([invoice, newer]).map((method) => method.id)).toEqual([
			'wcpos_email_invoice',
		]);
	});
	it('a method the app can drive is no longer offered on the Legacy tab', () => {
		const legacy = makeMethod({ id: 'legacy', capture: { mode: 'webview' } });
		const fallback = makeMethod({ id: 'fallback', capture: { webview_available: true } });
		expect(legacyPaymentMethods([invoice, legacy, fallback]).map((method) => method.id)).toEqual([
			'legacy',
			'fallback',
		]);
	});
});
