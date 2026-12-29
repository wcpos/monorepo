import * as React from 'react';
import { View } from 'react-native';

import Animated, { useAnimatedRef, useScrollViewOffset } from 'react-native-reanimated';

import { Breadcrumb } from '@wcpos/components/breadcrumb';
import { PosterPlaceholder } from '@wcpos/components/poster-tile';
import { type EngineRecord, QueryHandle, useDocField } from '@wcpos/query';
import { useGround } from '@wcpos/components/lib/ground';
import { cn } from '@wcpos/components/lib/utils';

import { useT } from '../../../../../contexts/translations';
import { useGuardedExtendLimit, useQueryHandleFields } from '../../../../../query';
import { useUISettings } from '../../../contexts/ui-settings';
import { useWithheldFields, withholdGridFields } from '../../../contexts/withheld-fields';
import {
	DealCell,
	DealFade,
	DealStagedContext,
	FRONT,
	type Measurable,
	useAirspace,
	useDeal,
} from '../deal-stack';
import { HandleProductsFooter } from '../handle-footer';
import { ProductTile } from '../tiles/product-tile';
import { TileGrid } from '../tiles/tile-grid';
import { TileGround } from '../../../components/data-table/surface';
import { VariableProductTile } from '../tiles/variable-product-tile';
import { LevelBack } from '../level-back';
import { GridLoadingRow } from '../tiles/grid-footer';
import { BrowseRootFooter } from './browse-root-footer';
import { type BrowseBy, type BrowseTerm, termKey, termsTally } from './browse-source';
import { type LevelAnswer, useLevelSnapshot } from './level-snapshot';
import { ParentTermTile, TermTile } from './term-tile';
import { useArmedEndReached } from './use-armed-end-reached';

import type { SnapshotFields } from '../../../../../query';
import type { GridFields } from '../tiles/product-tile';

// Beside the answer, a level re-renders for the engine's paging opinion (its guard and arm):
// the footer reads the spinner itself, the stage hands the answer down as state.
const PAGING_FIELDS: SnapshotFields = ['pending', 'exhausted', 'total'];
type Crumb = { label: string; onPress: () => void; testID?: string };

const ALL: BrowseTerm = { kind: 'all' };

/** The term set at the root of a browse mode: All products first, then the terms, on the grid's columns. */
export function BrowseRootGrid({
	terms,
	onOpen,
	handle,
	settled,
	source = 'categories',
	narrowed = false,
}: {
	terms: BrowseTerm[];
	source?: Exclude<BrowseBy, 'all'>;
	narrowed?: boolean;
	onOpen: (term: BrowseTerm, target?: Measurable) => void;
	/** The root products handle: the till's footer under the term set. */
	handle?: QueryHandle;
	/** No level is over the root: the shared query is the root's (its footer's numbers). */
	settled?: boolean;
}) {
	// The term whose copy is out on the stage steps aside, as a dealt product tile does.
	// The stage stages the path entry itself (`{ kind: 'term', term, target }`).
	const staged = React.useContext(DealStagedContext) as { kind?: string; term?: BrowseTerm } | null;
	const lifted = staged?.kind === 'term' && staged.term ? termKey(staged.term) : null;
	// One array per term set, so the grid's rows (and the list's data) hold across stage renders.
	const tiles = React.useMemo(() => [ALL, ...terms], [terms]);

	return (
		// Tiles are cards already: they sit straight on the ground (`TileGround`), as the products
		// grid's do.
		<View className="flex h-full flex-col" testID="browse-root">
			<TileGround>
				<TileGrid
					tiles={tiles}
					rowKey={(row) => termKey(row[0])}
					renderTile={(term) => (
						<TermTile
							key={termKey(term)}
							term={term}
							onPress={onOpen}
							lifted={lifted === termKey(term)}
						/>
					)}
				/>
			</TileGround>
			{handle && (
				<BrowseRootFooter
					handle={handle}
					settled={settled}
					source={source}
					termCount={terms.length}
					narrowed={narrowed}
				/>
			)}
		</View>
	);
}

// How many product placeholders a cold level holds: a row's worth, so the deal goes out with shape.
const PLACEHOLDER_ROWS = 1;
// The products grid's onEndReachedThreshold.
const END_REACHED_THRESHOLD = 0.1;

// The parent's row stays above the rows dealt out from under it. A list wraps each row in a
// cell of its own, so the lift goes on the cell: a row's own zIndex stops at that wrapper.
const frontRow = ({ index }: { index: number }) => (index === 0 ? FRONT : undefined);

/** A product that has not arrived yet: its slot is held, in a tile's own shape. */
function ProductPlaceholder() {
	return <PosterPlaceholder grow testID="product-placeholder" />;
}

/**
 * One term's contents as a dealt grid: the term itself in slot 0 (the way back), its child
 * terms, then its products. The level shows its own answer (`useLevelSnapshot`), held while a
 * child is over it and while the query gathers its set on the way back, so the tiles travelling
 * home are the tiles that came out. All products is this same level, with no children.
 */
export function TermLevelGrid({
	term,
	children,
	answer,
	narrowed = false,
	source,
	settled,
	showProducts,
	crumb,
	back,
	onOpenTerm,
	onDrillProduct,
	variationsStyle,
	handle,
	actions,
	empty,
}: {
	/** The dealt parent (slot 0). */
	term: BrowseTerm;
	/** Child terms, already filtered by display type. */
	children: BrowseTerm[];
	/** The products query's answer, attributed by the stage; `undefined` while it gathers. */
	answer: LevelAnswer | undefined;
	narrowed?: boolean;
	source: Exclude<BrowseBy, 'all'>;
	/** This level is the deepest: the query is its own (the stage's word). */
	settled: boolean;
	/** The display type is not `subcategories`. */
	showProducts: boolean;
	/** The place, without a second count. */
	crumb: { parents: Crumb[]; here: string };
	back: () => void;
	onOpenTerm: (term: BrowseTerm, target?: Measurable) => void;
	onDrillProduct: (record: EngineRecord<'products'>, target?: Measurable) => void;
	variationsStyle: string;
	/** The root products handle (the live query's): paging opinion and the footer's spinner. */
	handle: QueryHandle;
	/** The root query's actions: the level extends the window as the cashier scrolls. */
	actions: { extendLimit: () => void };
	/** Shown under slot 0 when the level answered with no products and no child terms. */
	empty: React.ReactNode;
}) {
	const t = useT();
	const ground = useGround();
	const prefix =
		children.length > 0 && source !== 'shortcuts'
			? termsTally(source, children.length, t)
			: undefined;
	// A level can be thousands of products: rows virtualise, and a `DealCell` in a row that has
	// scrolled out is unmounted (its deal timing is by index, nothing is lost).
	const scroller = useAnimatedRef<Animated.FlatList<number[]>>();
	const scroll = useScrollViewOffset(scroller);
	// The slots rest inside this node; the stage measures it so the deal lands on the grid, not
	// on the stage it is inset from.
	const { placeGrid } = useDeal();
	const slotsNode = React.useRef<React.ComponentRef<typeof View>>(null);
	// Tiles in flight may paint above the scroller, over the crumb row (see useAirspace).
	const air = useAirspace(scroll, scroller);
	const { uiSettings } = useUISettings('pos-products');
	const columns = useDocField(uiSettings, (value) => value.gridColumns);
	const storedGridFields = useDocField(uiSettings, (value) => value.gridFields) as GridFields;
	const withheld = useWithheldFields();
	const gridFields = React.useMemo(
		() => withholdGridFields(storedGridFields, withheld),
		[storedGridFields, withheld]
	);
	// The stage stages the path entry itself (`{ kind: 'term', term, target }`) or the product drill.
	const staged = React.useContext(DealStagedContext) as { kind?: string; term?: BrowseTerm } | null;
	const lifted = staged?.kind === 'term' && staged.term ? termKey(staged.term) : null;

	// This level's own answer, held while the shared query is another level's.
	const shown = useLevelSnapshot(answer, settled);
	const loaded = shown?.hits.length ?? 0;
	// The footer's total is this level's too (as the variations footer takes its parent's count),
	// not the live handle's, which may already be another level's. Handed as a value (the
	// footer's `total`), never wrapped as a stream: a stream lands one commit after the count,
	// and a changed answer (a sync, the query settling on a return) would paint the new count
	// over the old denominator for a frame. `null` while the level has no answer: no denominator.
	const snapshot = useQueryHandleFields(handle, PAGING_FIELDS);
	const placeSize = term.kind === 'term' ? term.count : term.kind === 'all' ? snapshot.total : 0;
	const short =
		showProducts && !narrowed && shown?.total !== undefined && shown.total < (placeSize ?? 0);
	const total =
		shown?.total === undefined
			? null
			: narrowed
				? shown.total
				: Math.max(placeSize ?? 0, shown.total);
	// The query is windowed (#1221): the level asks for more as the cashier nears its end, as the
	// products grid does. A level of subcategories alone has nothing to page, and a level a child
	// is over does not own the query: neither may move it.
	// A handle that has not answered is in flight for paging (a fresh handle opens with no demand
	// declared yet): an arm must wait for its answer, not be spent on its opening snapshot.
	const paging = { pending: snapshot.pending || !snapshot.ready, exhausted: snapshot.exhausted };
	const extend = useGuardedExtendLimit(actions.extendLimit, loaded, paging);
	// An end-reached while the demand is pending is armed and fired once it clears (the list
	// will not fire again for the same rows). So is one before the slots measure a positive
	// height: a products screen kept mounted but inactive lays out at zero size, and zero
	// geometry reads as end-reached. use-armed-end-reached.
	const owned = showProducts && settled;
	const { onEndReached, onViewport } = useArmedEndReached(extend, paging.pending, owned, {
		measuresViewport: true,
	});

	// Until the query answers, a row's worth of product slots is held, so the deal never waits.
	const products: (EngineRecord<'products'> | null)[] = !showProducts
		? []
		: shown === undefined
			? Array.from({ length: columns * PLACEHOLDER_ROWS }, () => null)
			: shown.hits.map((hit) => hit.record);
	// Answered with nothing to show: the way back stays in slot 0 and the empty state sits under
	// it. A level whose products are hidden by its display type is not empty.
	const isEmpty = showProducts && shown !== undefined && loaded === 0 && children.length === 0;
	const count = 1 + children.length + products.length;
	const rows = React.useMemo(
		() =>
			Array.from({ length: Math.ceil(count / columns) }, (_, row) =>
				Array.from({ length: columns }, (_, column) => row * columns + column)
			),
		[count, columns]
	);
	// Where each row rests. A level mixes term tiles with product tiles, and product tiles grow
	// with the grid fields (SKU, stock, cost lines), so rows are not the tapped tile's height and
	// a cell's start is reached back from its row's measured top. A list wraps each row in a cell
	// of its own, so a row's own layout `y` is 0 within it: a row's top is the sum of the measured
	// heights above it (the list has no header or separators), known once all of them are. A row
	// that is not known yet leaves its cells on the arithmetic.
	const [heights, setHeights] = React.useState<readonly (number | undefined)[]>([]);
	const measureRow = React.useCallback((row: number, height: number) => {
		setHeights((known) => {
			if (known[row] === height) return known;
			const next = Array.from({ length: Math.max(known.length, row + 1) }, (_, i) => known[i]);
			next[row] = height;
			return next;
		});
	}, []);
	const rowTops = React.useMemo(() => {
		const tops: number[] = [];
		let top = 0;
		for (let row = 0; row < rows.length; row += 1) {
			tops.push(top);
			const height = heights[row];
			if (height === undefined) break;
			top += height;
		}
		return tops;
	}, [heights, rows.length]);

	// The last parent is the crumb's back control; it keeps the stable back testID.
	const parents = crumb.parents.map((entry, index) =>
		index === crumb.parents.length - 1 ? { ...entry, testID: 'products-breadcrumb-back' } : entry
	) as [Crumb, ...Crumb[]];

	const renderSlot = (index: number) => {
		if (index === 0) return <ParentTermTile term={term} onPress={back} />;
		if (index <= children.length) {
			const child = children[index - 1];
			return (
				<TermTile term={child} onPress={onOpenTerm} lifted={lifted === termKey(child)} dealt />
			);
		}
		const record = products[index - 1 - children.length];
		if (!record) return <ProductPlaceholder />;
		return record.payload.type === 'variable' ? (
			<VariableProductTile
				record={record}
				gridFields={gridFields}
				variationsStyle={variationsStyle}
				onDrill={onDrillProduct}
				grow
			/>
		) : (
			<ProductTile record={record} gridFields={gridFields} grow />
		);
	};

	return (
		// Escape and the edge swipe go back one level, as the variations pane's do.
		<LevelBack onBack={back} testID="browse-level">
			{/* The crumb is a row of its own on the ground above the grid (drill-in.tsx): never
			    over the grid, never inside a card. */}
			<DealFade>
				<Breadcrumb
					parents={parents}
					here={crumb.here}
					autoFocus
					className={ground.px}
					testID="products-breadcrumb"
				/>
			</DealFade>
			<View className="min-h-0 flex-1" testID="browse-level-surface">
				<TileGround>
					{/* The air frame moves itself in flight (`marginTop`): its own element, inside
					    the ground, so it never replaces the ground's `-mt-1`. */}
					<View testID="browse-level-air" className="min-h-0 flex-1" style={air.frame}>
						<View
							ref={slotsNode}
							className="min-h-0 flex-1"
							testID="browse-level-slots"
							onLayout={(event) => {
								onViewport(event.nativeEvent.layout.height);
								placeGrid(slotsNode.current as Measurable);
							}}
						>
							<Animated.FlatList
								ref={scroller}
								className="flex-1"
								style={air.scroller}
								testID="browse-level-scroller"
								keyboardShouldPersistTaps="handled"
								data={rows}
								keyExtractor={(_, rowIndex) => String(rowIndex)}
								CellRendererComponentStyle={frontRow}
								onEndReachedThreshold={END_REACHED_THRESHOLD}
								// Android detaches rows outside the viewport by default, so a tile bound below the
								// fold flew unseen; rows outside the render window still unmount.
								removeClippedSubviews={false}
								onEndReached={owned ? onEndReached : undefined}
								// A row's measured top reaches cells the list would otherwise not re-render.
								extraData={rowTops}
								renderItem={({ item: row, index: rowIndex }) => (
									<View
										className={cn('flex-row', ground.tileRow)}
										style={rowIndex === 0 ? FRONT : undefined}
										onLayout={(event) => measureRow(rowIndex, event.nativeEvent.layout.height)}
									>
										{row.map((index) =>
											index >= count ? (
												<View key={index} className="flex-1" />
											) : (
												<DealCell
													key={index}
													index={index}
													count={count}
													columns={columns}
													scroll={scroll}
													restY={rowTops[rowIndex]}
												>
													{renderSlot(index)}
												</DealCell>
											)
										)}
									</View>
								)}
								ListFooterComponent={
									// Furniture, as the crumb and the footer are: it fades with the deal.
									isEmpty ? (
										<DealFade className="items-center justify-center p-4">{empty}</DealFade>
									) : short ? (
										<GridLoadingRow />
									) : undefined
								}
							/>
						</View>
					</View>
				</TileGround>
				{/* No products footer under a level that shows only its subcategories. */}
				{showProducts && (
					<DealFade>
						<HandleProductsFooter
							handle={handle}
							total={total}
							drawnCount={loaded}
							prefix={prefix}
						/>
					</DealFade>
				)}
			</View>
		</LevelBack>
	);
}
