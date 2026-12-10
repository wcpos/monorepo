/* eslint-disable import/first */

/**
 * The web list is the virtualized list itself (no native frame), and it must still hand the
 * caller's `ListEmptyComponent` on: a country search with no match, or a tags picker on a store
 * with no tags, otherwise showed a bare search box with no "No results" row.
 */
import * as React from 'react';

const mockPlatform = { OS: 'web' };

import { fireEvent, render, screen } from '@testing-library/react';

import { Combobox, ComboboxContent, ComboboxInput, ComboboxList } from './combobox';

jest.mock('@wcpos/utils/platform', () => ({ Platform: mockPlatform }), { virtual: true });

jest.mock('react-native-gesture-handler', () => ({ ScrollView: jest.fn() }));

jest.mock('../keyboard-controller', () => ({
	KeyboardAvoidingView: jest.requireActual('react-native').View,
	useKeyboardState: () => false,
}));

jest.mock('react-native-safe-area-context', () => ({
	SafeAreaInsetsContext: React.createContext(null),
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

type Children = React.PropsWithChildren;
type MockOption = { value: string; label: string };
type MockInputProps = {
	value?: string;
	onChangeText?: (text: string) => void;
	placeholder?: string;
};
type MockListProps = {
	data: MockOption[];
	renderItem: (info: { item: MockOption; index: number }) => React.ReactNode;
	ListEmptyComponent?: React.ComponentType | React.ReactElement | null;
};

jest.mock('@rn-primitives/popover', () => ({
	Root: ({ children }: Children) => <>{children}</>,
	Trigger: ({ children }: Children) => <button>{children}</button>,
	Portal: ({ children }: Children) => <>{children}</>,
	Overlay: ({ children }: Children) => <div>{children}</div>,
	Content: ({ children }: Children) => <div data-testid="combobox-content">{children}</div>,
	useRootContext: () => ({ open: true, onOpenChange: () => undefined }),
}));

jest.mock('../input', () => ({
	Input: ({ value, onChangeText, placeholder }: MockInputProps) => (
		<input
			aria-label={placeholder}
			value={value ?? ''}
			onChange={(event) => onChangeText?.(event.currentTarget.value)}
		/>
	),
}));

// Renders the empty component exactly when the real web list does: no rows and one was given.
jest.mock('../virtualized-list', () => ({
	Root: ({ children }: Children) => <div>{children}</div>,
	List: ({ data, renderItem, ListEmptyComponent: Empty }: MockListProps) => (
		<div>
			{data.length === 0 && Empty ? (
				React.isValidElement(Empty) ? (
					Empty
				) : (
					<Empty />
				)
			) : (
				data.map((item, index) => <div key={item.value}>{renderItem({ item, index })}</div>)
			)}
		</div>
	),
	Item: ({ children }: Children) => <>{children}</>,
	useItemContext: jest.fn(),
}));

jest.mock('../lib/use-arrow-key-navigation', () => ({ useArrowKeyNavigation: jest.fn() }));

jest.mock('../icon', () => ({ Icon: ({ name }: { name: string }) => <span>{name}</span> }));

function renderList() {
	render(
		<Combobox>
			<ComboboxContent>
				<ComboboxInput placeholder="Search countries" />
				<ComboboxList
					data={[
						{ value: 'IE', label: 'Ireland' },
						{ value: 'ES', label: 'Spain' },
					]}
					estimatedItemSize={36}
					renderItem={({ item }) => <span>{item.label}</span>}
					ListEmptyComponent={<span>No results</span>}
				/>
			</ComboboxContent>
		</Combobox>
	);
}

describe('Combobox web list', () => {
	it('renders the caller’s empty component when the search matches nothing', () => {
		renderList();
		fireEvent.change(screen.getByLabelText('Search countries'), { target: { value: 'zzqxw' } });
		expect(screen.getByText('No results')).toBeInTheDocument();
	});

	it('renders the rows, not the empty component, while the search matches', () => {
		renderList();
		fireEvent.change(screen.getByLabelText('Search countries'), { target: { value: 'Spa' } });
		expect(screen.getByText('Spain')).toBeInTheDocument();
		expect(screen.queryByText('No results')).toBeNull();
	});
});
