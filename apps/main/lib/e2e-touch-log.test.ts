import * as React from 'react';
import { type GestureResponderEvent, Pressable, Text, View } from 'react-native';

import { render } from '@testing-library/react-native';
// @ts-expect-error React Native publishes no types for this module.
import pressEvents from 'react-native/Libraries/Pressability/PressabilityPerformanceEventEmitter';

import { e2eTouchProps } from './e2e-touch-log';

type Row = [type: unknown, props: Record<string, unknown> | null, stateNode?: unknown];

const handler = () => true;
const press = { onResponderGrant: handler };
const list = { onResponderGrant: handler, onScrollShouldSetResponder: handler };
function Component() {
	return null;
}
const text: Row = ['RCTText', {}];
const bare: Row = [Component, null];
const grid: Row = ['RCTScrollView', { testID: 'grid', ...list }];
const tile: Row = ['RCTView', { testID: 'tile', ...press }];

/** An event target whose fiber path is `rows`, the touched view first. */
const targetOf = (...rows: Row[]) => ({
	__internalInstanceHandle: rows.reduceRight<object | null>(
		(parent, [type, memoizedProps, stateNode]) => ({
			type,
			memoizedProps,
			stateNode,
			return: parent,
		}),
		null
	),
});
const showing = (currentProps: Row[1]) => ({ canonical: { currentProps } });
const eventOn = (target: unknown, more = {}) =>
	({ target, ...more }) as unknown as GestureResponderEvent;
type Name = string | null;
const line = (view: Name, ids: string[], pressable: Name, scroll: Name) =>
	`WCPOS_E2E touch start ${JSON.stringify({ view, ids, pressable, scroll })}`;

let warn: jest.SpyInstance;
const lines = () => warn.mock.calls.map((call) => call.join(' '));

beforeEach(() => {
	warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('touch lines', () => {
	it('logs start, end and cancel of a touch on text in a pressable row, and only logs', () => {
		const event = eventOn(
			targetOf(
				text,
				['RCTView', { testID: 'store-row-1', ...press }],
				['RCTView', { testID: 'connect-screen' }]
			),
			{ preventDefault: jest.fn(), stopPropagation: jest.fn(), persist: jest.fn() }
		);
		expect(Object.keys(e2eTouchProps)).toEqual([
			'onTouchStartCapture',
			'onTouchEndCapture',
			'onTouchCancelCapture',
		]);
		for (const log of Object.values(e2eTouchProps)) expect(log(event)).toBeUndefined();

		const json =
			'{"view":"RCTText","ids":["store-row-1","connect-screen"],"pressable":"store-row-1","scroll":null}';
		expect(lines()).toEqual([
			`WCPOS_E2E touch start ${json}`,
			`WCPOS_E2E touch end ${json}`,
			`WCPOS_E2E touch cancel ${json}`,
		]);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(event.stopPropagation).not.toHaveBeenCalled();
		expect(event.persist).not.toHaveBeenCalled();
	});

	it.each<[string, Row[], string]>([
		[
			'no pressable above; a component with onResponderGrant is not a view',
			[
				['RCTView', { testID: 'a' }],
				[Component, { testID: 'b', ...press }],
			],
			line('RCTView', ['a'], null, null),
		],
		[
			'a recycled row by the props it shows now',
			[
				text,
				['RCTView', { testID: 'product-1', ...press }, showing({ testID: 'product-2', ...press })],
			],
			line('RCTText', ['product-2'], 'product-2', null),
		],
		[
			'a view that was pressable one render ago',
			[['RCTView', { testID: 'row', ...press }, showing({ testID: 'row' })]],
			line('RCTView', ['row'], null, null),
		],
		[
			'views without current props by their memoized ones',
			[
				['RCTView', { testID: 'none', ...press }],
				['RCTView', { testID: 'null' }, null],
				['RCTScrollView', { testID: 'no-canonical', ...list }, {}],
			],
			line('RCTView', ['none', 'null', 'no-canonical'], 'none', 'no-canonical'),
		],
		[
			'a pressable without a testID inside a named one',
			[
				['RCTText', { testID: 'label' }],
				['RCTView', press],
				['RCTView', { testID: 'outer', ...press }],
			],
			line('RCTText', ['label', 'outer'], 'outer', null),
		],
		[
			'a pressable with no testID at all',
			[['RCTView', press]],
			line('RCTView', [], 'RCTView', null),
		],
		[
			'four ids at most, each once',
			['a', 'a', 'b', 'a', 'c', 'd', 'e'].map((testID) => ['RCTView', { testID }]),
			line('RCTView', ['a', 'b', 'c', 'd'], null, null),
		],
		[
			'a pressable in a scroll view',
			[tile, grid],
			line('RCTView', ['tile', 'grid'], 'tile', 'grid'),
		],
		['plain text in a scroll view', [text, grid], line('RCTText', ['grid'], null, 'grid')],
		[
			'a scroll view without a testID',
			[text, ['RCTScrollView', list]],
			line('RCTText', [], null, 'RCTScrollView'),
		],
		[
			'a scroll view inside a pressable',
			[grid, tile],
			line('RCTScrollView', ['grid', 'tile'], 'tile', 'grid'),
		],
		['fibers with null props', [['RCTView', null], bare], line('RCTView', [], null, null)],
	])('%s', (_name, rows, expected) => {
		e2eTouchProps.onTouchStartCapture(eventOn(targetOf(...rows)));
		expect(lines()).toEqual([expected]);
	});

	it.each([[null], [undefined], [7], [{}], [targetOf()]])(
		'target %j logs an empty line',
		(target) => {
			e2eTouchProps.onTouchStartCapture(eventOn(target));
			expect(lines()).toEqual([line(null, [], null, null)]);
		}
	);

	it.each([
		['pin-pane-keypad-key-5', 'pin-pane-keypad-key'],
		['keypad-key-7', 'keypad-key'],
		['open-register-key-00', 'open-register-key'],
		['customer-email-jo-key-1@example.com', 'customer-email'],
		['checkout-quick-20.00', 'checkout-quick'],
		['den-tile-20', 'den-tile'],
		['remove-coupon-SUMMER', 'remove-coupon'],
		['state-select-option-CA', 'state-select-option'],
		['country-select-option-US', 'country-select-option'],
		['customer-select-option-5', 'customer-select-option'],
		['variation-option-Extra-option-large', 'variation-option'],
		['pin-pane-keypad', 'pin-pane-keypad'],
		['checkout-percent-15', 'checkout-percent-15'],
	])('%s is logged as %s', (testID, cut) => {
		e2eTouchProps.onTouchStartCapture(
			eventOn(targetOf(['RCTView', { testID, ...press }], ['RCTScrollView', { testID, ...list }]))
		);
		expect(lines()).toEqual([line('RCTView', [cut], cut, cut)]);
	});

	it('reads no position, value, text or label into the line', () => {
		const secret = { value: '4242', children: 'Jo', accessibilityLabel: 'Jo, $20' };
		e2eTouchProps.onTouchStartCapture(
			eventOn(targetOf(['RCTView', { testID: 'field', ...secret, ...press }]), {
				nativeEvent: { pageX: 11, locationX: 12, timestamp: 13 },
			})
		);
		expect(lines()).toEqual([line('RCTView', ['field'], 'field', null)]);
	});
});

describe('press lines, from the real emitter', () => {
	const GRANT = 'RESPONDER_GRANT';
	const RELEASE = 'RESPONDER_RELEASE';
	const ENTER = 'ENTER_PRESS_RECT';
	const LEAVE = 'LEAVE_PRESS_RECT';
	it.each<[string, string[], string[]]>([
		[
			'a cancelled long press',
			[GRANT, 'DELAY', 'LONG_PRESS_DETECTED', 'RESPONDER_TERMINATED'],
			[GRANT, 'LONG_PRESS_DETECTED', 'RESPONDER_TERMINATED'],
		],
		['a resting finger', [GRANT, ENTER, ENTER, ENTER, RELEASE], [GRANT, ENTER, RELEASE]],
		['out and back in', [GRANT, ENTER, LEAVE, ENTER], [GRANT, ENTER, LEAVE, ENTER]],
		['two taps', [GRANT, RELEASE, GRANT, RELEASE], [GRANT, RELEASE, GRANT, RELEASE]],
		['the same signal twice', [GRANT, GRANT, RELEASE, RELEASE], [GRANT, GRANT, RELEASE, RELEASE]],
	])('%s', (_name, signals, logged) => {
		for (const signal of signals) pressEvents.emitEvent(() => ({ signal, nativeTimestamp: 1 }));
		expect(lines()).toEqual(logged.map((signal) => `WCPOS_E2E press ${signal}`));
	});
});

it('a tap on a real Pressable: its own signals around the root touch lines', async () => {
	const onPress = jest.fn(() => console.warn('app onPress'));
	const screen = await render(
		React.createElement(
			View,
			{ testID: 'root', ...e2eTouchProps },
			React.createElement(
				Pressable,
				{ testID: 'settings', onPress },
				React.createElement(Text, null, 'Open')
			)
		)
	);
	const event = {
		target: { __internalInstanceHandle: screen.getByText('Open').unstable_fiber },
		currentTarget: { measure: jest.fn() },
		nativeEvent: { timestamp: 1 },
		persist: jest.fn(),
	};
	const button = screen.getByTestId('settings').props;
	const root = screen.getByTestId('root').props;
	// The renderer runs the responder plugin before the touch handlers; this follows that order.
	button.onResponderGrant(event);
	root.onTouchStartCapture(event);
	button.onResponderRelease(event);
	root.onTouchEndCapture(event);

	const json = '{"view":"Text","ids":["settings","root"],"pressable":"settings","scroll":null}';
	expect(lines()).toEqual([
		'WCPOS_E2E press RESPONDER_GRANT',
		`WCPOS_E2E touch start ${json}`,
		'WCPOS_E2E press RESPONDER_RELEASE',
		'app onPress',
		`WCPOS_E2E touch end ${json}`,
	]);
});
