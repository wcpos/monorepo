/** @jest-environment jsdom */
import * as React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';

import { TermLevelGrid } from './term-grid';

// The shared loading row stays real; its animated native leaf does not run in jsdom.
jest.mock('@wcpos/components/loader', () => ({ Loader: () => <span /> }));
jest.mock('../../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../../jest/translate').createTestT(),
}));
jest.mock('../../../contexts/ui-settings', () => ({
	useUISettings: () => ({
		uiSettings: {
			gridColumns: 2,
			gridFields: {
				name: true,
				price: false,
				tax: false,
				on_sale: false,
				category: false,
				sku: false,
				barcode: false,
				stock_quantity: false,
				cost_of_goods_sold: false,
			},
		},
	}),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: (doc: Record<string, unknown>, read: (value: Record<string, unknown>) => unknown) =>
		read(doc),
}));
// The guard is the products grid's own (#1221); here it reports the loaded count it was given.
const guarded = jest.fn();
jest.mock('../../../../../query', () => {
	const React = jest.requireActual<typeof import('react')>('react');
	return {
		useGuardedExtendLimit: (extend: () => void, count: number) => () => {
			guarded(count);
			extend();
		},
		// The real reader, field selection aside: the level sees every snapshot change.
		useQueryHandleFields: (handle: { subscribe: never; value: unknown }) =>
			React.useSyncExternalStore(handle.subscribe, () => handle.value),
	};
});
jest.mock('../tiles/product-tile', () => ({
	ProductTile: ({ record, grow }: { record: { uuid: string }; grow?: boolean }) => (
		<div data-testid={`product-${record.uuid}`} data-grow={!!grow} />
	),
}));
jest.mock('../tiles/variable-product-tile', () => ({
	VariableProductTile: ({
		record,
		onDrill,
		variationsStyle,
		grow,
	}: {
		record: { uuid: string };
		onDrill: (record: unknown) => void;
		variationsStyle: string;
		grow?: boolean;
	}) => (
		<button
			data-testid={`variable-${record.uuid}`}
			data-style={variationsStyle}
			data-grow={!!grow}
			onClick={() => onDrill(record)}
		/>
	),
}));
// The real tiles, each reporting whether the level asked it to grow to its row.
jest.mock('./term-tile', () => {
	const actual = jest.requireActual('./term-tile');
	return {
		...actual,
		TermTile: (props: { dealt?: boolean }) => (
			<div data-dealt={String(!!props.dealt)}>
				<actual.TermTile {...props} />
			</div>
		),
	};
});
// The footer takes its denominator as a value (the level's own, never the live snapshot's
// census). Every render's pair is logged, so a test can see what each commit would have painted,
// not only where the DOM settled.
const mockFooterRenders: { count: number; total: number | null }[] = [];
jest.mock('../handle-footer', () => ({
	HandleProductsFooter: ({
		drawnCount: count,
		total,
		prefix,
	}: {
		drawnCount: number;
		total: number | null;
		prefix?: string;
	}) => {
		mockFooterRenders.push({ count, total });
		return (
			<footer data-testid="products-footer" data-count={count} data-total={String(total)}>
				{prefix && `${prefix} · `}Showing {count} of {total}
			</footer>
		);
	},
}));
const placeGrid = jest.fn();
jest.mock('../deal-stack', () => ({
	useLiftedLayout: () => undefined,
	DealCell: ({
		children,
		index,
		count,
		columns,
		restY,
	}: React.PropsWithChildren<{
		index: number;
		count: number;
		columns: number;
		restY?: number;
	}>) => (
		<div
			data-testid={`cell-${index}`}
			data-count={count}
			data-columns={columns}
			data-rest-y={String(restY)}
		>
			{children}
		</div>
	),
	DealFade: ({ children }: React.PropsWithChildren) => <div data-testid="fades">{children}</div>,
	FRONT: { zIndex: 1 },
	DealStagedContext: jest.requireActual('react').createContext(null),
	useDeal: () => ({ placeGrid }),
	useAirspace: () => ({}),
	useCopyPicture: () => undefined,
	useDealCards: () => null,
	useDealBackStyle: () => ({}),
}));
// The list renders every row it is handed, wrapped as its cells are (with the cell style the
// grid asks for), and an end-reached is a scroll on it.
jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	default: {
		// Every term tile is a stack now: its cards are an animated view.
		View: ({ children, testID }: React.PropsWithChildren<{ testID?: string }>) => (
			<div data-testid={testID}>{children}</div>
		),
		FlatList: ({
			data,
			renderItem,
			keyExtractor,
			testID,
			onEndReached,
			ListFooterComponent,
			CellRendererComponentStyle,
			removeClippedSubviews,
			keyboardShouldPersistTaps,
		}: {
			data: unknown[];
			renderItem: (input: { item: unknown; index: number }) => React.ReactNode;
			keyExtractor: (item: unknown, index: number) => string;
			testID: string;
			onEndReached: () => void;
			ListFooterComponent?: React.ReactNode;
			CellRendererComponentStyle?: (input: { item: unknown; index: number }) => unknown;
			removeClippedSubviews?: boolean;
			keyboardShouldPersistTaps?: string;
		}) => (
			<div
				data-testid={testID}
				data-remove-clipped={String(removeClippedSubviews)}
				data-taps={keyboardShouldPersistTaps}
				onScroll={onEndReached}
			>
				{data.map((item, index) => (
					<div
						key={keyExtractor(item, index)}
						data-testid={`row-${index}`}
						data-cell-style={JSON.stringify(CellRendererComponentStyle?.({ item, index }) ?? null)}
					>
						{renderItem({ item, index })}
					</div>
				))}
				{ListFooterComponent}
			</div>
		),
	},
	useAnimatedRef: () => ({ current: null }),
	useAnimatedStyle: (style: () => object) => style(),
	useScrollViewOffset: () => ({ value: 0 }),
}));
jest.mock('@wcpos/components/lib/device', () => ({
	usePointer: () => 'fine',
	useIsPhone: () => false,
}));
jest.mock('react-native-gesture-handler', () => ({
	GestureDetector: ({ children }: React.PropsWithChildren) => children,
	Gesture: {
		Pan: () => {
			const pan = {
				runOnJS: () => pan,
				enabled: () => pan,
				hitSlop: () => pan,
				activeOffsetX: () => pan,
				failOffsetY: () => pan,
				onEnd: () => pan,
			};
			return pan;
		},
	},
}));
// The leaf components pull in native-only modules; the level's structure is what is tested.
jest.mock('@wcpos/components/button', () => ({
	Button: React.forwardRef<
		HTMLButtonElement,
		React.PropsWithChildren<{ testID: string; onPress: () => void }>
	>(function Button({ children, testID, onPress }, ref) {
		return (
			<button ref={ref} data-testid={testID} onClick={onPress}>
				{children}
			</button>
		);
	}),
}));
jest.mock('@wcpos/components/hstack', () => ({
	HStack: ({ children, testID }: React.PropsWithChildren<{ testID?: string }>) => (
		<div data-testid={testID}>{children}</div>
	),
}));
jest.mock('@wcpos/components/text', () => ({
	Text: ({ children, testID }: React.PropsWithChildren<{ testID?: string }>) => (
		<span data-testid={testID}>{children}</span>
	),
	TextClassContext: React.createContext(undefined),
}));
jest.mock('@wcpos/components/vstack', () => ({
	VStack: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}));
jest.mock('@wcpos/components/icon', () => ({
	Icon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
}));
jest.mock('@wcpos/components/image', () => ({ Image: () => null }));
jest.mock('../../../components/product/product-image-placeholder', () => ({
	PRODUCT_IMAGE_PLACEHOLDER: 'placeholder.png',
}));

const drinks = { kind: 'term' as const, id: 1, name: 'Drinks', count: 12 };
const hot = { kind: 'term' as const, id: 2, name: 'Hot', count: 6, parent: 1 };
const latte = { uuid: 'l', payload: { type: 'variable', name: 'Latte' } };
const flat = { uuid: 'f', payload: { type: 'simple', name: 'Flat White' } };
// The handle as a reader sees it (one snapshot, driven with `set`): the level reads the paging
// opinion from it; the footer reads the spinner; the answer comes down from the stage as state.
type FakeHandle = import('@wcpos/query').QueryHandle & {
	set(partial: Record<string, unknown>): void;
};
const { fakeQueryHandle } = jest.requireActual('@wcpos/core-test/fake-query-handle') as {
	fakeQueryHandle: (initial?: Record<string, unknown>) => FakeHandle;
};
// `total` is the live snapshot's census — never a level's denominator (the level hands its own).
const handle = fakeQueryHandle({ total: 220 });
const base = () => ({
	source: 'categories',
	term: drinks,
	children: [hot],
	answer: { hits: [{ record: latte }, { record: flat }], total: 80 },
	settled: true,
	showProducts: true,
	crumb: { parents: [{ label: 'Categories', onPress: jest.fn() }], here: 'Drinks' },
	back: jest.fn(),
	onOpenTerm: jest.fn(),
	onDrillProduct: jest.fn(),
	variationsStyle: 'drill',
	handle,
	actions: { extendLimit: jest.fn() },
	empty: <span data-testid="no-data-message">nothing</span>,
});
type Props = React.ComponentProps<typeof TermLevelGrid>;
const level = (overrides: Record<string, unknown> = {}) =>
	({ ...base(), ...overrides }) as unknown as Props & ReturnType<typeof base>;

beforeEach(() => {
	guarded.mockClear();
	placeGrid.mockClear();
});

// react-native-web drives `onLayout` from a ResizeObserver jsdom lacks; it leaves the handler on
// the node, so a layout is delivered the way the observer would.
type LaidOut = HTMLElement & { __reactLayoutHandler?: (event: unknown) => void };
const layOut = (height: number) =>
	act(() =>
		(screen.getByTestId('browse-level-slots') as LaidOut).__reactLayoutHandler?.({
			nativeEvent: { layout: { x: 0, y: 0, width: 400, height } },
		})
	);

it('deals the parent first, then child terms, then products, on the grid columns', () => {
	const props = level();
	render(<TermLevelGrid {...props} />);
	const cells = ['browse-parent', 'browse-term-2', 'variable-l', 'product-f'];
	cells.forEach((id, index) => {
		expect(screen.getByTestId(`cell-${index}`).contains(screen.getByTestId(id))).toBe(true);
		expect(screen.getByTestId(`cell-${index}`).dataset).toMatchObject({ count: '4', columns: '2' });
	});
	// A dealt product tile grows to its row (the cell gives it no height of its own).
	expect(screen.getByTestId('product-f').dataset.grow).toBe('true');
	expect(screen.getByTestId('variable-l').dataset).toMatchObject({ grow: 'true', style: 'drill' });
	// A child term is dealt too, and keeps its own height there (term-tile.tsx, TileSize).
	expect(screen.getByTestId('browse-term-2').parentElement!.dataset.dealt).toBe('true');
	// Rows below the fold but inside the render window stay attached, so their tiles are seen
	// for the whole of their flight (Android detaches clipped subviews by default).
	expect(screen.getByTestId('browse-level-scroller').dataset.removeClipped).toBe('false');
	// The parent's row stays above the rows that come out from under it.
	expect(screen.getByTestId('row-0').dataset.cellStyle).toBe('{"zIndex":1}');
	expect(screen.getByTestId('row-1').dataset.cellStyle).toBe('null');
	fireEvent.click(screen.getByTestId('browse-parent'));
	expect(props.back).toHaveBeenCalled();
	fireEvent.click(screen.getByTestId('browse-term-2'));
	expect(props.onOpenTerm).toHaveBeenCalledWith(hot, expect.anything());
	fireEvent.click(screen.getByTestId('variable-l'));
	expect(props.onDrillProduct).toHaveBeenCalledWith(latte);
});

it('puts the crumb in a row of its own above the grid, the footer alone owns the count', () => {
	const props = level();
	render(<TermLevelGrid {...props} />);
	const crumb = screen.getByTestId('products-breadcrumb');
	const slots = screen.getByTestId('browse-level-slots');
	// Never inside the grid: a row on the ground above it, fading with the furniture.
	expect(slots.contains(crumb)).toBe(false);
	expect(crumb.compareDocumentPosition(slots) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	expect(screen.getAllByTestId('fades')[0].contains(crumb)).toBe(true);
	// The query TOTAL, not the two loaded rows.
	expect(screen.getByTestId('products-footer').dataset.total).toBe('80');
	expect(screen.getByTestId('products-breadcrumb-here').textContent).toBe('Drinks');
	// The last parent is the crumb's way back and keeps the stable back testID.
	fireEvent.click(screen.getByTestId('products-breadcrumb-back'));
	expect(props.crumb.parents[0].onPress).toHaveBeenCalled();
	// The footer counts the loaded rows of the level's own total.
	expect(screen.getByTestId('products-footer').dataset).toMatchObject({
		count: '2',
		total: '80',
	});
});

it('reports the node its slots rest in, so the deal lands on the grid', () => {
	render(<TermLevelGrid {...level()} />);
	const slots = screen.getByTestId('browse-level-slots');
	expect(slots.contains(screen.getByTestId('browse-level-scroller'))).toBe(true);
	layOut(600);
	expect(placeGrid).toHaveBeenCalledWith(slots);
});

it('rests each cell on the measured top of its row, summing the rows above it', () => {
	// Two columns: the parent and the child term in row 0, two product tiles in row 1.
	render(<TermLevelGrid {...level()} />);
	const row = (index: number) => screen.getByTestId(`row-${index}`).firstElementChild as LaidOut;
	// Row 0's top is the grid's top; row 1's waits for row 0, and keeps the arithmetic until then.
	expect(screen.getByTestId('cell-0').dataset.restY).toBe('0');
	expect(screen.getByTestId('cell-2').dataset.restY).toBe('undefined');
	// The list wraps each row in a cell of its own, so the row's own `y` is 0: only its height counts.
	act(() =>
		row(0).__reactLayoutHandler?.({
			nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 230 } },
		})
	);
	expect(screen.getByTestId('cell-2').dataset.restY).toBe('230');
	expect(screen.getByTestId('cell-3').dataset.restY).toBe('230');
	// A row that grows (placeholders replaced by taller product tiles) moves the rows under it.
	act(() =>
		row(0).__reactLayoutHandler?.({
			nativeEvent: { layout: { x: 0, y: 0, width: 400, height: 250 } },
		})
	);
	expect(screen.getByTestId('cell-2').dataset.restY).toBe('250');
});

it('footers a replaced total in the same commit as its new count, never the old denominator for a frame', () => {
	const { rerender } = render(<TermLevelGrid {...level()} />);
	expect(screen.getByTestId('products-footer').dataset).toMatchObject({ count: '2', total: '80' });
	// The level's answer changes under it (a sync): both numbers land in ONE commit.
	const other = { uuid: 'x', payload: { type: 'simple', name: 'Other' } };
	mockFooterRenders.length = 0;
	rerender(
		<TermLevelGrid
			{...level({
				answer: { hits: [{ record: latte }, { record: flat }, { record: other }], total: 81 },
			})}
		/>
	);
	expect(screen.getByTestId('products-footer').dataset).toMatchObject({ count: '3', total: '81' });
	// …and no commit painted the new count over the old denominator ("3 of 80").
	expect(mockFooterRenders.length).toBeGreaterThan(0);
	expect(mockFooterRenders).toEqual(mockFooterRenders.map(() => ({ count: 3, total: 81 })));
});

it('keeps its own products while a child level is over it', () => {
	const { rerender } = render(<TermLevelGrid {...level()} />);
	const other = { uuid: 'x', payload: { type: 'simple', name: 'Other' } };
	rerender(
		<TermLevelGrid
			{...level({ settled: false, answer: { hits: [{ record: other }], total: 1 } })}
		/>
	);
	expect(screen.getByTestId('product-f')).not.toBeNull();
	expect(screen.queryByTestId('product-x')).toBeNull();
	expect(screen.getByTestId('products-footer').dataset.total).toBe('80');
});

it('shows only child terms, and no products footer, for a subcategories display type', () => {
	render(<TermLevelGrid {...level({ showProducts: false })} />);
	expect(screen.queryByTestId('product-f')).toBeNull();
	expect(screen.queryByTestId('product-placeholder')).toBeNull();
	expect(screen.getByTestId('browse-term-2')).not.toBeNull();
	expect(screen.getByTestId('cell-0').dataset.count).toBe('2');
	expect(screen.queryByTestId('products-footer')).toBeNull();
	// Products hidden by the display type are not an empty level.
	expect(screen.queryByTestId('no-data-message')).toBeNull();
});

it('holds a row of placeholders for products until the query answers', () => {
	render(<TermLevelGrid {...level({ answer: undefined })} />);
	// One row's worth on the two columns: the deal goes out with shape.
	expect(screen.getAllByTestId('product-placeholder')).toHaveLength(2);
	// A tile's own shape: the square and the Poster band under it.
	expect(screen.getAllByTestId('product-placeholder')[0].children).toHaveLength(2);
	expect(screen.getByTestId('cell-0').dataset.count).toBe('4');
	expect(screen.queryByTestId('products-breadcrumb-detail')).toBeNull();
	expect(screen.queryByTestId('no-data-message')).toBeNull();
	expect(screen.getByTestId('products-footer').dataset).toMatchObject({
		count: '0',
		total: 'null',
	});
});

it('extends the query window when the cashier nears the end of the level', () => {
	const props = level();
	render(<TermLevelGrid {...props} />);
	layOut(600);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).toHaveBeenCalled();
	// Guarded on the level's own loaded rows.
	expect(guarded).toHaveBeenCalledWith(2);
});

// The list marks a content length notified even when the guard ignored it (pending): the end
// reached then is fired once pending clears, or a short page could never page again.
it('holds an armed end-reached while the handle has not answered, and fires it on the answer', () => {
	// A return to a parent level is a fresh handle that opens unanswered (no demand declared
	// yet, `pending: false`): the arm waits for its answer rather than spending itself on the
	// opening snapshot, where `exhausted` is nobody's opinion yet.
	const fresh = fakeQueryHandle({ ready: false, total: 220 });
	const props = level({ handle: fresh });
	render(<TermLevelGrid {...props} />);
	layOut(600);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
	act(() => fresh.set({ ready: true, exhausted: false }));
	expect(props.actions.extendLimit).toHaveBeenCalledTimes(1);
});

it('pages once when pending clears after an end-reached it ignored while pending', () => {
	const pendingHandle = fakeQueryHandle({ total: 220, pending: true });
	const props = level({ handle: pendingHandle });
	render(<TermLevelGrid {...props} />);
	layOut(600);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
	act(() => pendingHandle.set({ pending: false }));
	expect(props.actions.extendLimit).toHaveBeenCalledTimes(1);
	// Armed once, fired once: a later pending round-trip with no end-reached does not page.
	act(() => pendingHandle.set({ pending: true }));
	act(() => pendingHandle.set({ pending: false }));
	expect(props.actions.extendLimit).toHaveBeenCalledTimes(1);
});

it('drops an armed end-reached when the level is covered before pending clears', () => {
	const pendingHandle = fakeQueryHandle({ total: 220, pending: true });
	const props = level({ handle: pendingHandle });
	const { rerender } = render(<TermLevelGrid {...props} />);
	layOut(600);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	rerender(<TermLevelGrid {...props} settled={false} />);
	act(() => pendingHandle.set({ pending: false }));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
});

// A products screen kept mounted but inactive lays out at zero size, and zero geometry reads as
// end-reached: the hidden level must not extend the shared query (each new limit would hand the
// list a new handler and page again), and the end it saw is checked once when it shows again.
it('ignores an end-reached on a zero-size viewport, and pages once when the viewport is back', () => {
	const props = level();
	render(<TermLevelGrid {...props} />);
	// Not measured yet: no viewport.
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
	layOut(0);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
	// Shown again: the held end-reached is fired once, not once per zero-size report.
	layOut(600);
	expect(props.actions.extendLimit).toHaveBeenCalledTimes(1);
	layOut(640);
	expect(props.actions.extendLimit).toHaveBeenCalledTimes(1);
});

it('holds an end-reached armed while pending until the viewport is back too', () => {
	const pendingHandle = fakeQueryHandle({ total: 220, pending: true });
	const props = level({ handle: pendingHandle });
	render(<TermLevelGrid {...props} />);
	layOut(0);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	// Pending clears while the screen is still hidden: nothing moves yet.
	act(() => pendingHandle.set({ pending: false }));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
	layOut(600);
	expect(props.actions.extendLimit).toHaveBeenCalledTimes(1);
});

it('pages on an end-reached once the viewport is measured, and stops when it goes to zero', () => {
	const props = level();
	render(<TermLevelGrid {...props} />);
	layOut(600);
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).toHaveBeenCalledTimes(1);
	(props.actions.extendLimit as jest.Mock).mockClear();
	layOut(0);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
});

it('does not page the shared products query from a level that shows only subcategories', () => {
	const props = level({ showProducts: false });
	render(<TermLevelGrid {...props} />);
	layOut(600);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
	expect(guarded).not.toHaveBeenCalled();
});

it('does not page the shared products query from a level a child is over', () => {
	const props = level({ settled: false });
	render(<TermLevelGrid {...props} />);
	layOut(600);
	fireEvent.scroll(screen.getByTestId('browse-level-scroller'));
	expect(props.actions.extendLimit).not.toHaveBeenCalled();
});

it('shows the empty state under the parent tile when the level answered with nothing and has no children', () => {
	render(<TermLevelGrid {...level({ children: [], answer: { hits: [], total: 0 } })} />);
	expect(screen.getByTestId('browse-parent')).not.toBeNull();
	expect(screen.getByTestId('no-data-message')).not.toBeNull();
	expect(screen.queryByTestId('product-placeholder')).toBeNull();
	// Under slot 0, inside the list: the way back stays where it landed.
	expect(
		screen.getByTestId('browse-level-scroller').contains(screen.getByTestId('no-data-message'))
	).toBe(true);
	// Furniture, not a cell: it fades with the crumb and the footer, never drawn at rest over a
	// deal in flight nor blinking out on the way back.
	const fade = screen.getByTestId('no-data-message').closest('[data-testid="fades"]');
	expect(fade).not.toBeNull();
	expect(screen.getByTestId('browse-level-scroller').contains(fade)).toBe(true);
});

it('Escape goes back one level', () => {
	const props = level();
	render(<TermLevelGrid {...props} />);
	fireEvent.keyDown(screen.getByTestId('browse-level'), { key: 'Escape' });
	expect(props.back).toHaveBeenCalled();
});

it('is the All products level too: the All products tile in slot 0, no children', () => {
	render(<TermLevelGrid {...level({ term: { kind: 'all' }, children: [] })} />);
	expect(screen.getByTestId('cell-0').contains(screen.getByTestId('browse-parent'))).toBe(true);
	expect(screen.getByTestId('browse-parent').textContent).toContain('All products');
	expect(screen.queryByTestId('browse-term-2')).toBeNull();
	expect(screen.getByTestId('cell-2').contains(screen.getByTestId('product-f'))).toBe(true);
});

it('uses the place size until conditions narrow the level to local matches', () => {
	const props = level({ term: { ...drinks, count: 200 } });
	const { rerender } = render(<TermLevelGrid {...props} />);
	expect(screen.getByTestId('products-footer').dataset.total).toBe('200');
	rerender(<TermLevelGrid {...props} narrowed />);
	expect(screen.getByTestId('products-footer').dataset.total).toBe('80');
});

it('shows loading for a short place, but not narrowed or empty answers', () => {
	const props = level({ term: { ...drinks, count: 200 }, children: [] });
	const { rerender } = render(<TermLevelGrid {...props} />);
	expect(screen.getByTestId('pos-products-grid-loading')).toBeTruthy();
	rerender(<TermLevelGrid {...props} narrowed />);
	expect(screen.queryByTestId('pos-products-grid-loading')).toBeNull();
	rerender(<TermLevelGrid {...props} answer={{ hits: [], total: 0 }} />);
	expect(screen.getByTestId('no-data-message')).toBeTruthy();
	expect(screen.queryByTestId('pos-products-grid-loading')).toBeNull();
});

it('includes two child terms alongside the level’s own product tally', () => {
	render(<TermLevelGrid {...level({ children: [hot, { ...hot, id: 3, name: 'Cold' }] })} />);
	expect(screen.getByTestId('products-footer').textContent).toBe('2 categories · Showing 2 of 80');
});

// #4374: the default gives the first tap to the open keyboard, and the tile never acts.
it('lets the first tap on a tile act while the keyboard is open', () => {
	render(<TermLevelGrid {...level()} />);
	expect(screen.getByTestId('browse-level-scroller').dataset.taps).toBe('handled');
});
