/** @jest-environment jsdom */
import * as React from 'react';

import { act, render, screen } from '@testing-library/react';

import { FeeName } from './fee-name';
import { StripEdgeContext } from './strip-clear';

type Box = { style?: { paddingRight?: number }; onLayout?: (event: unknown) => void };
const mockBoxes: { meta?: Box } = {};

jest.mock('@wcpos/components/hstack', () => ({ HStack: jest.requireActual('react-native').View }));
jest.mock('@wcpos/components/vstack', () => ({ VStack: jest.requireActual('react-native').View }));
jest.mock('@wcpos/components/text', () => ({
	Text: ({
		children,
		decodeHtml,
		className,
		...props
	}: React.PropsWithChildren<
		Box & { decodeHtml?: boolean; className?: string; testID?: string; numberOfLines?: number }
	>) => {
		const { Text } = jest.requireActual('react-native');
		const { decode } = jest.requireActual('html-entities');
		if (props.testID === 'cart-fee-meta') mockBoxes.meta = props;
		return (
			<Text {...props} dataSet={{ classname: className, lines: props.numberOfLines }}>
				{decodeHtml && typeof children === 'string' ? decode(children) : children}
			</Text>
		);
	},
}));
jest.mock('@wcpos/components/editable-field', () => ({
	EditableField: () => <span data-testid="editable-name" />,
}));
jest.mock('../../hooks/use-update-cart-line', () => ({
	useUpdateCartLine: () => ({ updateCartLine: jest.fn() }),
}));

const props = {
	row: {
		original: {
			uuid: 'fee-1',
			type: 'line_items',
			item: {
				name: 'Gift wrap',
				meta_data: [
					{ id: 1, key: 'Colour', value: 'Red' },
					{ id: 2, key: '_private', value: 'x' },
					{ id: 3, key: 'Note', value: 'Happy &amp; merry' },
				],
			},
		},
	},
} as unknown as React.ComponentProps<typeof FeeName>;

function laidOut(right: number, lines: number) {
	const box = document.createElement('div');
	const text = box.appendChild(document.createElement('div'));
	text.setAttribute('dir', 'auto');
	text.style.lineHeight = '20px';
	box.getBoundingClientRect = () => ({ right }) as DOMRect;
	text.getBoundingClientRect = () => ({ height: lines * 20 }) as DOMRect;
	act(() => mockBoxes.meta?.onLayout?.({ nativeEvent: { layout: {}, target: box } }));
}

function Cell({ edge }: { edge: number | null }) {
	return (
		<StripEdgeContext.Provider value={edge}>
			<FeeName {...props} />
		</StripEdgeContext.Provider>
	);
}
const lines = () => Number(screen.getByTestId('cart-fee-meta').getAttribute('data-lines'));

it('joins only public metadata into a decoded subline', () => {
	render(<Cell edge={null} />);
	expect(screen.getByTestId('cart-fee-meta').textContent).toBe('Colour: Red · Note: Happy & merry');
	expect(screen.getByTestId('cart-fee-meta-Note').textContent).toBe('Happy & merry');
	expect(screen.queryByTestId('cart-fee-meta-_private')).toBeNull();
});

it('allows two unpadded meta lines with the strip closed', () => {
	render(<Cell edge={null} />);
	laidOut(400, 1);
	expect(mockBoxes.meta?.style?.paddingRight).toBe(0);
	expect(lines()).toBe(2);
});

it('keeps one meta line clear of an open fine-pointer strip and releases it on close', () => {
	const { rerender } = render(<Cell edge={null} />);
	laidOut(400, 1);
	rerender(<Cell edge={300} />);
	expect(mockBoxes.meta?.style?.paddingRight).toBe(100);
	expect(lines()).toBe(1);
	rerender(<Cell edge={null} />);
	expect(mockBoxes.meta?.style?.paddingRight).toBe(0);
	expect(lines()).toBe(2);
});
