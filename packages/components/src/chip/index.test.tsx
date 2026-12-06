import * as React from 'react';
import { Platform } from 'react-native';

import { fireEvent, render, screen, within } from '@testing-library/react';

import { Chip } from './index';
import { DeviceScope } from '../lib/device';

// jsdom has no matchMedia, which the press wash's pointer gate reads. No query matches (a
// coarse pointer, as on a tablet); a test that needs a pointer names it with `DeviceScope`.
window.matchMedia = (query: string) =>
	({
		matches: false,
		media: query,
		addEventListener: () => {},
		removeEventListener: () => {},
	}) as unknown as MediaQueryList;
const mockImpact = jest.fn();
jest.mock('expo-haptics', () => ({
	impactAsync: (...args: unknown[]) => mockImpact(...args),
	ImpactFeedbackStyle: { Light: 'light' },
}));
beforeEach(() => mockImpact.mockClear());

// Keep RNW press/focus behavior; expose classes because Jest does not compile Uniwind.
jest.mock('react-native', () => {
	const actual = jest.requireActual('react-native');
	const presses = new Map();
	const longPresses = new Map();
	const received = new Map();
	return {
		...actual,
		presses,
		longPresses,
		received,
		View: ({ testID, ...props }: { testID?: string }) =>
			React.createElement('div', { ...props, 'data-testid': testID }),
		Pressable: ({
			className,
			...props
		}: import('react-native').PressableProps & {
			ref?: React.Ref<import('react-native').View>;
		}) => {
			presses.set(props.testID, props.onPress);
			longPresses.set(props.testID, props.onLongPress);
			received.set(props.testID, props);
			return React.createElement(actual.Pressable, { ...props, dataSet: { classes: className } });
		},
		Text: ({ className, ...props }: import('react-native').TextProps) =>
			React.createElement(actual.Text, { ...props, dataSet: { classes: className } }),
	};
});
jest.mock('@rn-primitives/slot', () => ({ Slot: 'span' }));
// The mocked Icon reads the real `TextClassContext`, as the real Icon does, so an inherited ink
// shows up in its classes.
jest.mock('../icon', () => ({
	Icon: ({ name, className }: { name: string; className?: string }) => {
		const { TextClassContext } = jest.requireActual('../text');
		const inherited = React.useContext(TextClassContext) as string | undefined;
		return React.createElement('span', {
			'data-icon': name,
			'data-classes': [inherited, className].filter(Boolean).join(' '),
		});
	},
}));

// The chip resolves ONE ink from its state and provides it through `TextClassContext`; every glyph
// and word inherits it. A per-site colour is how the action glyph of an on chip drifted (#3068).
// Walk every inked node, not a named one, so a new glyph cannot be an outlier either.
it('one ink: every glyph, the label and the count of an on chip carry the selected ink', () => {
	const { container } = render(
		<Chip
			on
			icon="check"
			label="Paid"
			count={3}
			testID="chip"
			action={{ icon: 'menu', onPress: jest.fn(), accessibilityLabel: 'More' }}
		/>
	);
	const inked = Array.from(container.querySelectorAll<HTMLElement>('[data-classes]'))
		.map((node) => node.dataset.classes ?? '')
		.filter((classes) => /\btext-(?:muted-|selected-)?foreground\b/.test(classes));
	// leading glyph, label, count, action glyph
	expect(inked.length).toBeGreaterThanOrEqual(4);
	for (const classes of inked) {
		expect(classes).toMatch(/\btext-selected-foreground\b/);
		expect(classes).not.toMatch(/\btext-(?:muted-)?foreground\b/);
	}
});

it.each([
	[{}, 'border-chip-border', 'text-foreground'],
	[{ on: true }, 'bg-selected border-selected', 'text-selected-foreground'],
	[{ dimmed: true }, 'opacity-45', 'text-foreground'],
	[{ add: true }, 'border-dashed', 'text-muted-foreground'],
])('renders chip state %j', (state, root, label) => {
	render(<Chip label="Morning menu" testID="chip" {...state} />);
	expect(screen.getByTestId('chip').dataset.classes).toContain(root);
	expect(screen.getByTestId('chip-label').dataset.classes).toContain(label);
	expect(screen.getByTestId('chip-label').dataset.classes).not.toMatch(/truncate|text-sm/);
});
it('gives each press target of a sm chip the 44 pt band, and a split root no press', () => {
	const { presses } = jest.requireMock<{ presses: Map<string, unknown> }>('react-native');
	const onPress = jest.fn();
	const { rerender } = render(<Chip label="Menu" testID="chip" size="sm" onPress={onPress} />);
	expect(screen.getByTestId('chip').contains(screen.getByTestId('min-target-band'))).toBe(true);
	fireEvent.click(screen.getByTestId('chip'));
	expect(onPress).toHaveBeenCalledTimes(1);
	rerender(<Chip label="Menu" testID="chip" size="sm" onPress={onPress} onClear={() => {}} />);
	for (const half of ['chip-label', 'chip-clear'])
		expect(within(screen.getByTestId(half)).getByTestId('min-target-band')).toBeTruthy();
	expect(presses.get('chip')).toBeUndefined();
	rerender(<Chip label="Menu" testID="chip" onPress={onPress} />);
	expect(screen.queryByTestId('min-target-band')).toBeNull();
});
it.each([
	[undefined, 'h-ctl', 'text-base'],
	['sm' as const, 'h-8', 'text-sm'],
])('size %s sets the height and label size, keeping the on-state', (size, height, text) => {
	render(
		<DeviceScope pointer="fine">
			<Chip label="Menu" testID="chip" size={size} on />
		</DeviceScope>
	);
	const root = screen.getByTestId('chip').dataset.classes?.split(' ') ?? [];
	expect(root).toEqual(
		expect.arrayContaining([
			height,
			'rounded-chip',
			'bg-selected',
			'border-selected',
			'active:bg-selected',
			'web:hover:bg-selected',
		])
	);
	const label = screen.getByTestId('chip-label').dataset.classes?.split(' ') ?? [];
	expect(label).toEqual(expect.arrayContaining([text, 'text-selected-foreground']));
});
it('keeps the label at one weight, regular, in both states, so a lit pill is no wider than an unlit one', () => {
	// A heavier face is wider: `font-semibold` on the on-state grew the pill a pixel and every
	// pill after it in the row jumped with each toggle (owner's video, 2026-10-30; ledger line 21).
	// Regular, one step below a Button's medium, as Polaris, Carbon, Spectrum and Fluent draw tags.
	const { rerender } = render(<Chip label="Menu" testID="chip" />);
	const weights = () =>
		(screen.getByTestId('chip-label').dataset.classes?.split(' ') ?? []).filter((c) =>
			c.startsWith('font-')
		);
	const off = weights();
	rerender(<Chip label="Menu" testID="chip" on />);
	expect(weights()).toEqual(off);
	expect(off).toEqual(['font-normal']);
});
it('announces the on-state on the press target, with or without a clear control', () => {
	// Web: a button's toggle state is aria-pressed (aria-selected is not allowed on role=button).
	const { rerender } = render(<Chip label="Menu" testID="chip" on />);
	expect(screen.getByTestId('chip')).toHaveAttribute('aria-pressed', 'true');
	expect(screen.getByTestId('chip')).not.toHaveAttribute('aria-selected');
	rerender(<Chip label="Menu" testID="chip" on onClear={jest.fn()} />);
	expect(screen.getByTestId('chip-label')).toHaveAttribute('aria-pressed', 'true');
	expect(screen.getByTestId('chip')).not.toHaveAttribute('aria-pressed');
	rerender(<Chip label="Menu" testID="chip" on={false} />);
	expect(screen.getByTestId('chip')).toHaveAttribute('aria-pressed', 'false');
});
it('a read-only chip shows its on-state without being a button', () => {
	const onPress = jest.fn();
	render(<Chip label="Selected" testID="chip" on readOnly onPress={onPress} />);
	const chip = screen.getByTestId('chip');
	expect(chip).not.toHaveAttribute('role', 'button');
	expect(chip).not.toHaveAttribute('aria-pressed');
	fireEvent.click(chip);
	expect(onPress).not.toHaveBeenCalled();
});
it('renders count zero and a leading icon', () => {
	const { container } = render(<Chip label="Menu" count={0} icon="plus" testID="chip" />);
	expect(screen.getByTestId('chip-count')).toHaveTextContent('0');
	expect(container.querySelector('[data-icon="plus"]')).not.toBeNull();
});
it('clear does not press the chip or surrounding trigger; label still presses', () => {
	const onPress = jest.fn();
	const onClear = jest.fn();
	const outer = jest.fn();
	render(
		<div onClick={outer}>
			<Chip label="Menu" testID="chip" onPress={onPress} onClear={onClear} />
		</div>
	);
	expect(screen.getByTestId('chip-clear')).toHaveAccessibleName('Remove');
	fireEvent.click(screen.getByTestId('chip-clear'));
	expect(onClear).toHaveBeenCalledTimes(1);
	expect(onPress).not.toHaveBeenCalled();
	expect(outer).not.toHaveBeenCalled();
	fireEvent.click(screen.getByTestId('chip-label'));
	expect(onPress).toHaveBeenCalledTimes(1);
	expect(screen.getByTestId('chip')).toHaveAttribute('tabindex', '-1');
	expect(screen.getByTestId('chip-label').closest('[role="button"]')).toHaveAttribute(
		'tabindex',
		'0'
	);
	expect(screen.getByTestId('chip-clear')).toHaveAttribute('tabindex', '0');
});
it('stops native clear propagation before clearing', () => {
	const onPress = jest.fn();
	const outer = jest.fn();
	let stopped = false;
	const onClear = jest.fn(() => {
		expect(stopped).toBe(true);
	});
	render(<Chip label="Menu" testID="chip" onPress={onPress} onClear={onClear} />);
	// RNW stops propagation internally. Invoke the actual handler with a native-like event
	// to prove that Chip itself stops it, not only the browser adapter.
	jest.requireMock('react-native').presses.get('chip-clear')({
		stopPropagation: () => {
			stopped = true;
		},
	});
	if (!stopped) {
		onPress();
		outer();
	}
	expect(onClear).toHaveBeenCalledTimes(1);
	expect(onPress).not.toHaveBeenCalled();
	expect(outer).not.toHaveBeenCalled();
});
it('clear keeps its pointerdown off a trigger listening on the chip root', () => {
	// A web Select trigger (`asChild`) puts this on the chip root and opens its menu from a mouse
	// pointerdown; stopping the press alone never reached it.
	const onPointerDown = jest.fn();
	const trigger = { onPointerDown } as object;
	render(<Chip label="Menu" testID="chip" onClear={jest.fn()} {...trigger} />);
	fireEvent.pointerDown(screen.getByTestId('chip-clear'));
	expect(onPointerDown).not.toHaveBeenCalled();
	// The label still reaches the trigger, so the pill opens its menu.
	fireEvent.pointerDown(screen.getByTestId('chip-label'));
	expect(onPointerDown).toHaveBeenCalledTimes(1);
});
it('honors a custom clear name and identifier', () => {
	render(
		<Chip label="Menu" onClear={jest.fn()} clearLabel="Clear menu" clearTestID="clear-menu" />
	);
	expect(screen.getByTestId('clear-menu')).toHaveAccessibleName('Clear menu');
});
it.each([{ dimmed: true }, { disabled: true }])('disables label and clear for %j', (state) => {
	const onPress = jest.fn();
	const onClear = jest.fn();
	render(<Chip {...state} label="Menu" testID="chip" onPress={onPress} onClear={onClear} />);
	expect(screen.getByTestId('chip')).toHaveAttribute('aria-disabled', 'true');
	fireEvent.click(screen.getByTestId('chip-label'));
	fireEvent.click(screen.getByTestId('chip-clear'));
	expect(onPress).not.toHaveBeenCalled();
	expect(onClear).not.toHaveBeenCalled();
});

it('keeps the split wrapper out of the tree, floors the clear target and forwards a boolean disabled', () => {
	// What the press targets receive (ledger lines 6, 7, 8): react-native-web compiles
	// `accessible` away in this harness. Codex review on #2189.
	const { received } = jest.requireMock<{ received: Map<string, Record<string, unknown>> }>(
		'react-native'
	);
	const classes = (id: string) => screen.getByTestId(id).dataset.classes?.split(' ') ?? [];
	const { rerender } = render(<Chip label="Menu" testID="chip" onClear={jest.fn()} />);
	expect(received.get('chip')?.accessible).toBe(false);
	expect(screen.getByTestId('chip')).toHaveAttribute('tabindex', '-1');
	for (const id of ['chip', 'chip-label', 'chip-clear'])
		expect(received.get(id)?.disabled).toBe(false);
	// The clear control is as wide as the chip is tall, at both sizes.
	expect(classes('chip-clear')).toEqual(expect.arrayContaining(['min-w-ctl', '-mr-3']));
	expect(classes('chip')).toContain('self-start');
	rerender(<Chip label="Menu" testID="chip" size="sm" dimmed onClear={jest.fn()} />);
	expect(classes('chip-clear')).toEqual(expect.arrayContaining(['min-w-8', '-mr-2.5']));
	for (const id of ['chip', 'chip-label', 'chip-clear'])
		expect(received.get(id)?.disabled).toBe(true);
	rerender(<Chip label="Menu" testID="chip" />);
	expect(received.get('chip')?.accessible).toBeUndefined();
	expect(received.get('chip')?.disabled).toBe(false);
});

describe('presses on the pressable surface', () => {
	const classes = (id: string) => screen.getByTestId(id).dataset.classes ?? '';
	const action = { icon: 'address' as const, onPress: jest.fn(), accessibilityLabel: 'Address' };
	const shapes = [
		['plain', {}, ['chip']],
		['clear', { onClear: jest.fn() }, ['chip', 'chip-label', 'chip-clear']],
		['action', { action }, ['chip', 'chip-label', 'chip-action']],
	] as const;

	// A coarse pointer keeps a hover after the tap: the wash stayed lit on touch web.
	it.each(shapes)('a coarse pointer gets no hover on any press target (%s)', (_, shape, ids) => {
		for (const on of [false, true]) {
			const { unmount } = render(
				<DeviceScope pointer="coarse">
					<Chip label="Menu" testID="chip" on={on} onPress={jest.fn()} {...shape} />
				</DeviceScope>
			);
			for (const id of ids) expect(classes(id)).not.toContain('hover:');
			unmount();
		}
	});

	it.each([
		[false, 'web:hover:bg-accent', 'web:hover:bg-selected'],
		[true, 'web:hover:bg-selected', 'web:hover:bg-accent'],
	])('a fine pointer hovers the pill, or each cell of an action chip (on=%s)', (on, hover, not) => {
		const fine = (props: object) =>
			render(
				<DeviceScope pointer="fine">
					<Chip label="Menu" testID="chip" on={on} {...props} />
				</DeviceScope>
			);
		const { unmount } = fine({});
		expect(classes('chip').split(' ')).toContain(hover);
		expect(classes('chip').split(' ')).not.toContain(not);
		unmount();
		fine({ action });
		expect(classes('chip')).not.toMatch(/active:bg|hover:/);
		for (const id of ['chip-label', 'chip-action']) {
			expect(classes(id).split(' ')).toContain(hover);
			expect(classes(id).split(' ')).not.toContain(not);
		}
	});

	it('the clear halves press on opacity, never a wash', () => {
		render(
			<DeviceScope pointer="fine">
				<Chip label="Menu" testID="chip" onClear={jest.fn()} />
			</DeviceScope>
		);
		for (const id of ['chip-label', 'chip-clear']) {
			expect(classes(id).split(' ')).toContain('active:opacity-70');
			expect(classes(id)).not.toMatch(/active:bg|hover:/);
		}
		expect(classes('chip').split(' ')).toContain('web:hover:bg-accent');
	});

	describe('on native', () => {
		const os = Platform.OS;
		beforeEach(() => ((Platform as { OS: string }).OS = 'ios'));
		afterEach(() => ((Platform as { OS: string }).OS = os));

		// One light haptic per press, as every Button and row gives; a split root takes no press.
		it.each([
			['a plain chip', {}, 'chip'],
			['the label half', { onClear: jest.fn() }, 'chip-label'],
			['the clear control', { onClear: jest.fn() }, 'chip-clear'],
			['the action cell', { action }, 'chip-action'],
		])('one light haptic for a press on %s', (_, shape, id) => {
			render(<Chip label="Menu" testID="chip" onPress={jest.fn()} {...shape} />);
			fireEvent.click(screen.getByTestId(id));
			expect(mockImpact).toHaveBeenCalledTimes(1);
			expect(mockImpact).toHaveBeenCalledWith('light');
		});

		it.each([{ disabled: true }, { dimmed: true }])('no haptic when %j', (state) => {
			const { unmount } = render(
				<Chip label="Menu" testID="chip" onPress={jest.fn()} {...state} />
			);
			fireEvent.click(screen.getByTestId('chip'));
			unmount();
			render(<Chip label="Menu" testID="chip" {...state} onClear={jest.fn()} />);
			fireEvent.click(screen.getByTestId('chip-label'));
			fireEvent.click(screen.getByTestId('chip-clear'));
			expect(mockImpact).not.toHaveBeenCalled();
		});
	});

	// One disabled dim across the controls tier (`pressable-surface` line 4).
	it.each([{ disabled: true }, { dimmed: true }])('%j dims the chip once', (state) => {
		const { rerender } = render(<Chip label="Menu" testID="chip" {...state} />);
		expect(classes('chip').split(' ')).toContain('opacity-45');
		for (const [shape, trail] of [
			[{ onClear: jest.fn() }, 'chip-clear'],
			[{ action }, 'chip-action'],
		] as const) {
			rerender(<Chip label="Menu" testID="chip" {...state} {...shape} />);
			expect(classes('chip').split(' ')).toContain('opacity-45');
			for (const id of ['chip-label', trail]) {
				expect(classes(id).split(' ')).toContain('opacity-100');
				expect(classes(id).split(' ')).not.toContain('opacity-45');
			}
		}
		rerender(<Chip label="Menu" testID="chip" />);
		expect(classes('chip')).not.toContain('opacity-');
	});

	// A dimmed chip is a tooltip's trigger (the POS filter bar's "not in variations" hint), which
	// opens on hover; and a disabled clear control still keeps its pointerdown off a trigger.
	it.each([{ disabled: true }, { dimmed: true }])('%j keeps the pointer on web', (state) => {
		render(<Chip label="Menu" testID="chip" {...state} onClear={jest.fn()} />);
		for (const id of ['chip', 'chip-label', 'chip-clear'])
			expect(classes(id)).not.toContain('pointer-events-none');
	});
});

describe('action', () => {
	const action = (onPress = jest.fn(), more: object = {}) => ({
		icon: 'address' as const,
		onPress,
		accessibilityLabel: 'Edit address',
		testID: 'chip-address',
		...more,
	});
	it('renders an icon-only cell with its own name and testID, defaulting the testID', () => {
		const { container, rerender } = render(<Chip label="Ada" testID="chip" action={action()} />);
		expect(screen.getByTestId('chip-address')).toHaveAccessibleName('Edit address');
		expect(screen.getByTestId('chip-address')).toHaveAttribute('role', 'button');
		expect(container.querySelector('[data-icon="address"]')).not.toBeNull();
		expect(screen.getByTestId('chip')).toHaveAttribute('tabindex', '-1');
		rerender(<Chip label="Ada" testID="chip" action={action(jest.fn(), { testID: undefined })} />);
		expect(screen.getByTestId('chip-action')).toHaveAccessibleName('Edit address');
	});
	it('presses the action and not the label, and the label and not the action', () => {
		const onPress = jest.fn();
		const onAction = jest.fn();
		const outer = jest.fn();
		render(
			<div onClick={outer}>
				<Chip label="Ada" testID="chip" onPress={onPress} action={action(onAction)} />
			</div>
		);
		fireEvent.click(screen.getByTestId('chip-address'));
		expect(onAction).toHaveBeenCalledTimes(1);
		expect(onPress).not.toHaveBeenCalled();
		expect(outer).not.toHaveBeenCalled();
		fireEvent.click(screen.getByTestId('chip-label'));
		expect(onPress).toHaveBeenCalledTimes(1);
		expect(onAction).toHaveBeenCalledTimes(1);
	});
	it('keeps its pointerdown off a trigger listening on the chip root', () => {
		const onPointerDown = jest.fn();
		render(<Chip label="Ada" testID="chip" action={action()} {...({ onPointerDown } as object)} />);
		fireEvent.pointerDown(screen.getByTestId('chip-address'));
		expect(onPointerDown).not.toHaveBeenCalled();
	});
	it.each([{ dimmed: true }, { disabled: true }])('is disabled with the chip for %j', (state) => {
		const onAction = jest.fn();
		render(<Chip {...state} label="Ada" testID="chip" action={action(onAction)} />);
		expect(screen.getByTestId('chip-address')).toHaveAttribute('aria-disabled', 'true');
		fireEvent.click(screen.getByTestId('chip-address'));
		expect(onAction).not.toHaveBeenCalled();
	});
	it('takes the clear control’s place: onClear is ignored when both are given', () => {
		render(<Chip label="Ada" testID="chip" onClear={jest.fn()} action={action()} />);
		expect(screen.queryByTestId('chip-clear')).toBeNull();
		expect(screen.getByTestId('chip-address')).toBeTruthy();
	});
	it('the label half hugs its content and shrinks, never a zero flex basis', () => {
		// With `flex-1` the cart customer chip showed only its avatar and pin on a cold start
		// (owner, iPad, 2026-11-08; ledger line 23).
		render(<Chip label="Ada" testID="chip" action={action()} />);
		const classes = screen.getByTestId('chip-label').getAttribute('data-classes') ?? '';
		expect(classes.split(' ')).toContain('shrink');
		expect(classes.split(' ')).not.toContain('flex-1');
	});
	// A chip in a phone grid tile fills it, and the trailing cell sits at the tile's edge
	// (ledger line 24); every other chip hugs its label (line 9).
	it.each([
		['action', { action: action() }],
		['clear control', { onClear: jest.fn() }],
	])('stretch fills the tile and lets the label half take the slack (%s)', (_, trail) => {
		const classes = (id: string) => screen.getByTestId(id).dataset.classes?.split(' ') ?? [];
		const { rerender } = render(<Chip label="Ada" testID="chip" {...trail} />);
		expect(classes('chip')).toContain('self-start');
		expect(classes('chip')).not.toContain('self-stretch');
		expect(classes('chip-label')).toContain('shrink');
		expect(classes('chip-label')).not.toContain('flex-1');
		rerender(<Chip label="Ada" testID="chip" stretch {...trail} />);
		expect(classes('chip')).toContain('self-stretch');
		expect(classes('chip')).not.toContain('self-start');
		expect(classes('chip-label')).toContain('flex-1');
		expect(classes('chip-label')).not.toContain('shrink');
	});
	it('fills each cell on its own, never the pill', () => {
		render(
			<DeviceScope pointer="fine">
				<Chip label="Ada" testID="chip" action={action()} />
			</DeviceScope>
		);
		const classes = (id: string) => screen.getByTestId(id).dataset.classes?.split(' ') ?? [];
		expect(classes('chip')).toEqual(expect.arrayContaining(['gap-0', 'px-0']));
		expect(classes('chip').join(' ')).not.toMatch(/active:bg|hover:/);
		expect(classes('chip-address')).toEqual(
			expect.arrayContaining([
				'active:bg-accent',
				'web:hover:bg-accent',
				'rounded-r-chip',
				'border-chip-border',
				'border-l-[length:var(--shape-ctl-border)]',
				'min-w-ctl',
			])
		);
	});
});

it('delivers long press to the label half of a clearable chip', () => {
	const onLongPress = jest.fn();
	render(<Chip label="Menu" testID="chip" onClear={jest.fn()} onLongPress={onLongPress} />);
	expect(jest.requireMock('react-native').longPresses.get('chip-label')).toBe(onLongPress);
});
it.each([false, true])(
	'right-click opens once and prevents the browser menu (split=%s)',
	(split) => {
		const onLongPress = jest.fn();
		const onPress = jest.fn();
		render(
			<Chip
				label="Menu"
				testID="chip"
				onPress={onPress}
				onClear={split ? jest.fn() : undefined}
				onLongPress={onLongPress}
			/>
		);
		expect(fireEvent.contextMenu(screen.getByTestId(split ? 'chip-label' : 'chip'))).toBe(false);
		expect(onLongPress).toHaveBeenCalledTimes(1);
		expect(onPress).not.toHaveBeenCalled();
	}
);
