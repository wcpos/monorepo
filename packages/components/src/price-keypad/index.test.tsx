/** @jest-environment jsdom */
import * as React from 'react';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import { DeviceScope } from '../lib/device';
import { PriceKeypad, type PriceKeypadHandle, type PriceKeypadProps } from './index';

// The keypad is the web presentation: load the web primitive (Radix under react-native-web),
// as the quantity keypad's suite does.
jest.mock('@rn-primitives/popover', () =>
	jest.requireActual(
		require.resolve('@rn-primitives/popover').replace(/index\.js$/, 'popover.web.js')
	)
);
jest.mock('react-native-reanimated', () => {
	const animation = { duration: () => animation, easing: () => animation };
	const mod: Record<string | symbol, unknown> = {
		__esModule: true,
		Keyframe: jest.fn(() => ({ duration: jest.fn() })),
		Easing: { bezier: jest.fn() },
		ReduceMotion: { System: 'system' },
		useSharedValue: (value: unknown) => jest.requireActual('react').useRef({ value }).current,
		useAnimatedStyle: () => ({}),
		withTiming: (value: unknown) => value,
	};
	return new Proxy(mod, { get: (target, key) => target[key] ?? animation });
});
jest.mock('../keyboard-controller', () => ({ KeyboardAvoidingView: () => null }));
jest.mock('react-native-safe-area-context', () => ({
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-haptics', () => ({ impactAsync: jest.fn() }));
jest.mock('../loader', () => ({ Loader: () => null }));
// The Uniwind/SVG icon's ESM build is not loadable here; the name is what is under test.
jest.mock('../icon', () => ({
	Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));

const labels = {
	backspace: 'Delete last digit',
	done: 'Done',
	discount: (percent: number) => `Discount (${percent}%)`,
	discountKey: (percent: number) => `−${percent}%`,
};
const format = (value: number) => `£${value.toFixed(2)}`;
const onChange = jest.fn();
beforeEach(() => {
	jest.useFakeTimers();
	onChange.mockClear();
});
afterEach(() => jest.useRealTimers());

async function open(props: Partial<PriceKeypadProps> = {}, phone = false) {
	render(
		<DeviceScope phone={phone}>
			<PriceKeypad
				testID="cart-price"
				value={3.2}
				format={format}
				discounts={[5, 10, 15]}
				labels={labels}
				onChange={onChange}
				{...props}
			/>
		</DeviceScope>
	);
	await press('cart-price');
}
/** A press, then the timers and the promise Floating UI positions the panel with. */
async function press(id: string) {
	fireEvent.click(screen.getByTestId(id));
	await act(async () => jest.runOnlyPendingTimers());
}
const shown = () => screen.getByTestId('price-keypad-value').textContent;
const display = () => screen.getByTestId('price-keypad-value').parentElement!.textContent;
const isOpen = () => screen.queryByTestId('price-keypad-value') !== null;
const panelNode = () => screen.getByTestId('price-keypad-value').closest('[tabindex]');
const panelKey = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

it('rests as the formatted price and opens on a press, with every key named', async () => {
	render(
		<DeviceScope phone={false}>
			<PriceKeypad
				testID="cart-price"
				value={3.2}
				format={format}
				discounts={[5, 10, 15]}
				labels={labels}
				onChange={onChange}
			/>
		</DeviceScope>
	);
	expect(screen.getByTestId('cart-price')).toHaveTextContent('£3.20');
	expect(isOpen()).toBe(false);
	await press('cart-price');
	expect(shown()).toBe('£3.20');
	for (const digit of '0123456789') {
		expect(screen.getByTestId(`keypad-key-${digit}`)).toHaveAttribute('aria-label', digit);
	}
	expect(screen.getByTestId('keypad-key-decimal')).toHaveAttribute('aria-label', '.');
	expect(screen.getByTestId('keypad-key-backspace')).toHaveAttribute(
		'aria-label',
		'Delete last digit'
	);
	expect(screen.getByTestId('keypad-key-done')).toHaveAttribute('aria-label', 'Done');
	const quick = screen.getByTestId('cart-price-discount-10');
	expect(quick).toHaveAttribute('aria-label', 'Discount (10%)');
	expect(quick).toHaveTextContent('−10%');
});

it('seven rows: display, quick keys, three of digits, separator 0 ⌫, ✓; no quick row without discounts', async () => {
	await open();
	expect(panelNode()!.children).toHaveLength(7);
	// Unsigned, as every keypad but the cart line's: no Return key, ✓ across the panel.
	expect(screen.queryByTestId('keypad-key-sign')).toBeNull();
	expect(screen.getByTestId('keypad-key-done')).toHaveStyle({ width: '192px' });
	await press('keypad-key-done');
	document.body.innerHTML = '';
	await open({ discounts: [] });
	expect(panelNode()!.children).toHaveLength(6);
	expect(screen.queryByTestId('cart-price-discount-5')).toBeNull();
});

it('draws eight quick keys at most', async () => {
	await open({ discounts: [5, 10, 15, 20, 25, 30, 35, 40, 45] });
	expect(screen.queryByTestId('cart-price-discount-45')).toBeNull();
	expect(screen.getByTestId('cart-price-discount-40')).toBeInTheDocument();
});

it('draws quick keys in ascending order without duplicates', async () => {
	await open({ discounts: [20, 10, 5] });
	expect(screen.getAllByTestId(/^cart-price-discount-/).map((key) => key.dataset.testid)).toEqual([
		'cart-price-discount-5',
		'cart-price-discount-10',
		'cart-price-discount-20',
	]);
	cleanup();
	await open({ discounts: [10, 10] });
	expect(screen.getAllByTestId('cart-price-discount-10')).toHaveLength(1);
});

it('four keys or fewer stay one row', async () => {
	await open({ discounts: [5, 10, 15, 20] });
	expect(panelNode()!.children).toHaveLength(7);
	for (const percent of [5, 10, 15, 20]) {
		expect(screen.getByTestId(`cart-price-discount-${percent}`)).toHaveStyle({ width: '48px' });
	}
});

it.each([
	{ discounts: [5, 10, 15, 20, 25], rows: 8 },
	{ discounts: [5, 10, 15, 20, 25, 30, 40, 50], rows: 9 },
])('five to eight keys sit on the digit columns', async ({ discounts, rows }) => {
	await open({ discounts });
	expect(panelNode()!.children).toHaveLength(rows);
	for (const [index, percent] of discounts.entries()) {
		const key = screen.getByTestId(`cart-price-discount-${percent}`);
		expect(key).toHaveStyle({ width: index < discounts.length - 2 ? '64px' : '96px' });
		expect(key.parentElement!.children[index % 3]).toBe(key);
	}
	expect(screen.getByTestId('keypad-key-done')).toHaveStyle({ width: '192px' });
});

it('the seventh key applies its own percent', async () => {
	await open({ discounts: [5, 10, 15, 20, 25, 30, 40, 50], value: 10 });
	await press('cart-price-discount-40');
	expect(shown()).toBe('£6.00');
	await press('keypad-key-done');
	expect(onChange).toHaveBeenCalledWith(6);
});

it('fewer quick keys stretch to fill the row, as ✓ fills its own', async () => {
	await open({ discounts: [10] });
	expect(screen.getByTestId('cart-price-discount-10')).toHaveStyle({ width: '192px' });
	await press('keypad-key-done');
	document.body.innerHTML = '';
	await open({ discounts: [5, 10] });
	expect(screen.getByTestId('cart-price-discount-5')).toHaveStyle({ width: '96px' });
	expect(screen.getByTestId('cart-price-discount-10')).toHaveStyle({ width: '96px' });
	await press('keypad-key-done');
	document.body.innerHTML = '';
	await open();
	expect(screen.getByTestId('cart-price-discount-15')).toHaveStyle({ width: '64px' });
});

it('typing replaces the price, and ✓ commits it', async () => {
	await open();
	await press('keypad-key-4');
	await press('keypad-key-decimal');
	await press('keypad-key-5');
	expect(shown()).toBe('4.5');
	expect(onChange).not.toHaveBeenCalled();
	await press('keypad-key-done');
	expect(onChange).toHaveBeenCalledTimes(1);
	expect(onChange).toHaveBeenCalledWith(4.5);
	expect(isOpen()).toBe(false);
});

it('a quick key shows the derivation and the discounted price, and ✓ commits it', async () => {
	await open();
	await press('cart-price-discount-10');
	expect(shown()).toBe('£2.88');
	expect(display()).toContain('£3.20 −10 %');
	expect(screen.getByTestId('cart-price-discount-10')).toHaveAttribute('aria-pressed', 'true');
	await press('keypad-key-done');
	expect(onChange).toHaveBeenCalledWith(2.88);
});

it('the lit key pressed again shows the stored price, and ✓ writes nothing', async () => {
	await open();
	await press('cart-price-discount-10');
	await press('cart-price-discount-10');
	expect(shown()).toBe('£3.20');
	expect(display()).not.toContain('−10 %');
	await press('keypad-key-done');
	expect(onChange).not.toHaveBeenCalled();
});

it('a digit after a quick key starts fresh', async () => {
	await open();
	await press('cart-price-discount-5');
	await press('keypad-key-2');
	expect(shown()).toBe('2');
	expect(screen.getByTestId('cart-price-discount-5')).toHaveAttribute('aria-pressed', 'false');
	await press('keypad-key-done');
	expect(onChange).toHaveBeenCalledWith(2);
});

it('0 is a price: a free line commits', async () => {
	await open();
	await press('keypad-key-0');
	await press('keypad-key-done');
	expect(onChange).toHaveBeenCalledWith(0);
});

it('Escape closes and keeps the stored price', async () => {
	await open();
	await press('keypad-key-9');
	fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
	await act(async () => jest.runOnlyPendingTimers());
	expect(isOpen()).toBe(false);
	expect(onChange).not.toHaveBeenCalled();
});

it('a press outside commits what was typed', async () => {
	await open();
	await press('keypad-key-7');
	fireEvent.mouseDown(screen.getByTestId('overlay-scrim'));
	await act(async () => jest.runOnlyPendingTimers());
	await press('overlay-scrim');
	expect(isOpen()).toBe(false);
	expect(onChange).toHaveBeenCalledWith(7);
});

it('the decimal key types the store separator, once', async () => {
	await open({ decimalSeparator: ',' });
	expect(screen.getByTestId('keypad-key-decimal')).toHaveTextContent(',');
	await press('keypad-key-1');
	await press('keypad-key-decimal');
	await press('keypad-key-decimal');
	await press('keypad-key-5');
	expect(shown()).toBe('1,5');
	await press('keypad-key-done');
	expect(onChange).toHaveBeenCalledWith(1.5);
});

it("a discount rounds to the currency's places", async () => {
	await open({ decimals: 0 });
	await press('cart-price-discount-15');
	expect(shown()).toBe('£3.00');
	await press('keypad-key-done');
	expect(onChange).toHaveBeenCalledWith(3);
});

it("stops typing at the currency's places", async () => {
	await open({ decimals: 2 });
	for (const key of ['1', 'decimal', '2', '3', '4']) await press(`keypad-key-${key}`);
	expect(shown()).toBe('1.23');
});

it('no decimal key for a currency without places, and the physical separator is ignored', async () => {
	await open({ decimals: 0 });
	expect(screen.queryByTestId('keypad-key-decimal')).toBeNull();
	expect(screen.getByTestId('keypad-key-0')).toHaveStyle({ width: '128px' });
	for (const key of ['1', '.', ',', '5']) panelKey(key);
	expect(shown()).toBe('15');
});

it('opened and closed with ✓, nothing pressed: nothing is written', async () => {
	await open();
	await press('keypad-key-done');
	expect(onChange).not.toHaveBeenCalled();
});

it('opened and pressed outside, nothing pressed: nothing is written', async () => {
	await open();
	fireEvent.mouseDown(screen.getByTestId('overlay-scrim'));
	await act(async () => jest.runOnlyPendingTimers());
	await press('overlay-scrim');
	expect(isOpen()).toBe(false);
	expect(onChange).not.toHaveBeenCalled();
});

it('typing exactly the stored price writes nothing', async () => {
	await open();
	for (const key of ['3', 'decimal', '2']) await press(`keypad-key-${key}`);
	await press('keypad-key-done');
	expect(onChange).not.toHaveBeenCalled();
});

it('a lone decimal press is not typing: a stray tap never zeroes the line', async () => {
	await open();
	await press('keypad-key-decimal');
	await press('keypad-key-done');
	expect(onChange).not.toHaveBeenCalled();
});

it('the physical keyboard types, and Enter commits', async () => {
	await open({ decimalSeparator: ',' });
	expect(document.activeElement).toBe(panelNode());
	for (const key of ['2', '.', '5', '0', 'Backspace']) panelKey(key);
	expect(shown()).toBe('2,5');
	panelKey('Enter');
	await act(async () => jest.runOnlyPendingTimers());
	expect(onChange).toHaveBeenCalledWith(2.5);
	expect(isOpen()).toBe(false);
});

it('grows down from the price, and up when the panel would leave the window', async () => {
	const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
	rect.mockReturnValue({ top: 100, height: 44 } as DOMRect);
	await open();
	const panel = () => screen.getByTestId('price-keypad-value').closest('[data-grow]');
	expect(panel()).toHaveAttribute('data-grow', 'down');
	await press('keypad-key-done');

	rect.mockReturnValue({ top: window.innerHeight - 200, height: 44 } as DOMRect);
	await press('cart-price');
	expect(panel()).toHaveAttribute('data-grow', 'up');
	// The quick keys and digits above, the display last, over the price.
	const rows = Array.from(panelNode()!.children);
	expect(rows[0].querySelector('[data-testid="cart-price-discount-5"]')).not.toBeNull();
	expect(rows[rows.length - 1].querySelector('[data-testid="price-keypad-value"]')).not.toBeNull();
	rect.mockRestore();
});

it('in a window it fits neither way, it opens the way with more room', async () => {
	// 1024 × 480, the price at y=150: the frame slides the panel inside (grow-keypad/frame.test.ts).
	const { innerHeight } = window;
	Object.defineProperty(window, 'innerHeight', { value: 480, configurable: true });
	const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
	rect.mockReturnValue({ top: 150, height: 44 } as DOMRect);
	await open();
	expect(screen.getByTestId('price-keypad-value').closest('[data-grow]')).toHaveAttribute(
		'data-grow',
		'down'
	);
	rect.mockRestore();
	Object.defineProperty(window, 'innerHeight', { value: innerHeight, configurable: true });
});

it('on a phone it is the sheet, with Done across the last row', async () => {
	await open({}, true);
	expect(screen.getByTestId('keypad-key-done')).toHaveTextContent('Done');
	await press('cart-price-discount-5');
	await press('keypad-key-done');
	expect(onChange).toHaveBeenCalledWith(3.04);
});

it('dismiss() closes and keeps the stored price (a scanner burst)', async () => {
	const ref = React.createRef<PriceKeypadHandle>();
	await open({ ref });
	await press('keypad-key-4');
	await act(async () => ref.current?.dismiss());
	expect(isOpen()).toBe(false);
	expect(onChange).not.toHaveBeenCalled();
});

it('disabled: nothing opens', async () => {
	await open({ disabled: true });
	expect(isOpen()).toBe(false);
});

describe('a blank price (a product not on sale)', () => {
	const blank = () => open({ value: undefined, discounts: [] });

	it('rests as a muted en dash, still pressable', async () => {
		await blank();
		expect(screen.getByTestId('cart-price')).toHaveTextContent('–');
		expect(isOpen()).toBe(true);
		expect(shown()).toBe('£0.00');
	});

	it('✓ with nothing typed writes nothing', async () => {
		await blank();
		await press('keypad-key-done');
		expect(onChange).not.toHaveBeenCalled();
	});

	it('typing writes the typed number, 0 included', async () => {
		await blank();
		await press('keypad-key-0');
		await press('keypad-key-done');
		expect(onChange).toHaveBeenCalledWith(0);
		await press('cart-price');
		await press('keypad-key-4');
		await press('keypad-key-done');
		expect(onChange).toHaveBeenLastCalledWith(4);
	});
});

it('a blank field rests on its placeholder, named by its form label and then its own text', () => {
	render(
		<DeviceScope phone={false}>
			<PriceKeypad
				testID="coupon-minimum"
				rest="field"
				placeholder="No minimum"
				labelledBy="coupon-minimum-label"
				describedBy="coupon-minimum-message"
				invalid
				format={format}
				labels={labels}
				onChange={onChange}
			/>
		</DeviceScope>
	);
	const trigger = screen.getByTestId('coupon-minimum');
	expect(trigger).toHaveTextContent('No minimum');
	expect(trigger).toHaveAttribute('aria-describedby', 'coupon-minimum-message');
	expect(trigger).toHaveAttribute('aria-invalid', 'true');
	const [label, own] = trigger.getAttribute('aria-labelledby')!.split(' ');
	expect(label).toBe('coupon-minimum-label');
	expect(trigger.id).toBe(own);
});
