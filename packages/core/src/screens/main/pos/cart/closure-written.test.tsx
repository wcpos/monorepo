/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { createTestT } from '../../../../../jest/translate';
import { ClosureWritten } from './closure-written';
import { useClosureView } from '../../reports/closures/closure-panel';
jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));
let mockClosure = {
	id: 'c',
	session_id: 's',
	register_id: 'r',
	number: 1,
	server_number: null as number | null,
	counted: { cash: '463.30' },
	expected: { cash: '480.80' },
	variance: { cash: '-17.50' },
	unsynced_count: 2,
	print_count: 0,
	printed_at: null as string | null,
	opened_at: '2026-09-29T08:00:00Z',
	closed_at: '2026-09-29T10:00:00Z',
	breakdowns: {},
};
const mockContext = {
	// The real context always carries the store; the count reads its decimals from it.
	store: { name: 'UK Store' },
	i18n: {},
	timezone: 'UTC',
	locale: 'en',
	formatMoney: (n: string) => `£${Number(n).toFixed(2)}`,
};
const mockPrint = jest.fn(async () => true);
/** The document on the screen, when it is not the row's own. */
let mockReceipt: { closure: object } | undefined;
jest.mock('../../reports/closures/closure-panel', () => ({
	useClosureView: jest.fn((row: typeof mockClosure) => {
		const [error, setError] = React.useState('');
		const [printCount, setPrintCount] = React.useState(row.print_count);
		return {
			doc: {
				printedTo: null,
				printHeld: false,
				isPrinting: false,
				isSyncing: false,
				templates: [],
				selectedTemplateId: null,
				setSelectedTemplateId: jest.fn(),
				allPrinters: [],
				printerSelection: { type: 'auto' },
				setPrinterSelection: jest.fn(),
				resolvedPrinter: null,
				mismatch: null,
				previewProps: { renderedHtml: '', previewPaperWidth: 'a4' },
				receiptData: mockReceipt ?? { closure: row },
				isOffline: true,
			},
			context: mockContext,
			settled: row,
			touched: new Set(),
			corrections: [],
			printCount,
			error,
			reprint: async () => {
				if (await mockPrint()) {
					setError('');
					setPrintCount((n) => n + 1);
				} else setError('Print failed');
			},
		};
	}),
}));
jest.mock('../../../../contexts/app-state', () => ({
	useStoreSession: () => ({ store: { name: 'UK Store' } }),
}));
jest.mock('../../../../hooks/use-store-day', () => ({
	useViewedStore: () => ({ name: 'UK Store' }),
}));
jest.mock('../../../../services/register/use-register-names', () => ({
	useRegisterNames: () => ({ r: 'Front' }),
}));
jest.mock('../../../../services/register-session/use-closure-document-context', () => ({
	useClosureDocumentContext: () => mockContext,
}));
jest.mock('../../receipt/receipt-body', () => ({
	ReceiptBody: () => <div data-testid="z-preview" />,
}));
jest.mock('../../receipt/printer-switcher', () => ({ PrinterSwitcher: () => null }));
jest.mock('../../receipt/template-switcher', () => ({ TemplateSwitcher: () => null }));
jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	default: { View: jest.requireActual('react-native').View },
	ZoomIn: { duration: () => ({ easing: () => ({ reduceMotion: () => undefined }) }) },
	ReduceMotion: { System: 'system' },
	Keyframe: jest.fn(() => ({ duration: jest.fn() })),
	Easing: { bezier: jest.fn(), linear: jest.fn() },
}));
jest.mock('../../../../contexts/translations', () => ({ useT: () => createTestT() }));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ currencySymbol: '£', format: (n: number) => `£${n.toFixed(2)}` }),
}));
jest.mock('../contexts/overlay-side', () => ({ usePanelSide: () => 'right' }));

jest.mock('../../../../hooks/use-locale', () => ({ useLocale: () => ({ code: 'en' }) }));
jest.mock('@wcpos/components/button', () => ({
	ButtonText: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	Button: ({
		children,
		onPress,
		testID,
		disabled,
		loading,
		className,
		size,
	}: {
		children: React.ReactNode;
		onPress: () => void;
		testID: string;
		disabled?: boolean;
		loading?: boolean;
		className?: string;
		size?: string;
	}) => (
		<button
			data-testid={testID}
			className={className}
			data-size={size}
			disabled={disabled || loading}
			onClick={onPress}
		>
			{children}
		</button>
	),
}));
jest.mock('@wcpos/components/input', () => ({
	Input: ({
		value,
		onChangeText,
		testID,
		secureTextEntry,
	}: {
		value: string;
		onChangeText: (v: string) => void;
		testID: string;
		secureTextEntry?: boolean;
	}) => (
		<input
			type={secureTextEntry ? 'password' : 'text'}
			data-testid={testID}
			value={value}
			onChange={(e) => onChangeText(e.target.value)}
		/>
	),
}));
jest.mock('@wcpos/components/text', () => ({
	...jest.requireActual('@wcpos/components/text'),
	Text: ({ children, testID }: { children: React.ReactNode; testID?: string }) => (
		<span data-testid={testID}>{children}</span>
	),
}));
jest.mock('@wcpos/components/icon', () => ({
	Icon: ({ testID }: { testID?: string }) => <span data-testid={testID} />,
}));
jest.mock('@wcpos/components/tone-disc', () => ({
	ToneDisc: ({ tone }: { tone: string }) => <span data-testid="tone-disc" data-tone={tone} />,
}));

const count = () => ({
	closure: mockClosure as never,
	kept: null as { tender: string; amount: string }[] | null,
	counted: '0',
	expected: '0',
	blind: false,
});

const held = {
	...mockClosure,
	sync_status: 'pending',
	breakdowns: { incomplete: { reason: 'no_answer', final: false } },
};

it('C1: a held close says Register closed and shows a warning', () => {
	render(<ClosureWritten count={{ ...count(), closure: held as never }} onDone={jest.fn()} />);
	expect(screen.getByTestId('closure-title').textContent).toContain('Register closed');
	expect(screen.queryByText('Closure 1 written')).toBeNull();
	expect(screen.getAllByTestId('tone-disc')[0].dataset.tone).toBe('warning');
	expect(screen.getByTestId('closure-incomplete').textContent).toContain(
		'The store has not confirmed these figures yet.'
	);
});

it('C2: completion while open restores the written title and removes the warning', () => {
	let latest: typeof mockClosure = held;
	const closure = { getLatest: () => latest };
	const props = { count: { ...count(), closure: closure as never }, onDone: jest.fn() };
	const view = render(<ClosureWritten {...props} />);
	expect(screen.getByTestId('closure-incomplete')).toBeTruthy();
	latest = mockClosure;
	view.rerender(<ClosureWritten {...props} />);
	expect(screen.getByTestId('closure-title').textContent).toContain('Closure 1 written');
	expect(screen.getAllByTestId('tone-disc')[0].dataset.tone).toBe('ok');
	expect(screen.queryByTestId('closure-incomplete')).toBeNull();
});

it('C3: a final mark keeps the warning and names the incomplete closure', () => {
	const closure = {
		...held,
		server_number: 7,
		sync_status: 'synced',
		breakdowns: { incomplete: { reason: 'missing', final: true } },
	};
	render(<ClosureWritten count={{ ...count(), closure: closure as never }} onDone={jest.fn()} />);
	expect(screen.getByTestId('closure-title').textContent).toContain('Closure 7 · incomplete');
	expect(screen.queryByText(/Closure .* written/)).toBeNull();
	expect(screen.getAllByTestId('tone-disc')[0].dataset.tone).toBe('warning');
	expect(screen.getByTestId('closure-incomplete')).toBeTruthy();
});

// POS-30F: a second count on a close still pending is not used; the cashier is told which one was.
it('says which count was kept, tender by tender, when the one just entered was not used, and only then', () => {
	const kept = [{ tender: 'Card counted', amount: '50' }];
	const view = render(<ClosureWritten count={{ ...count(), kept }} onDone={jest.fn()} />);
	expect(screen.getByTestId('closure-count-kept').textContent).toBe(
		'Your earlier count was kept. The count you just entered was not used.Card counted: £50.00'
	);
	view.rerender(<ClosureWritten count={count()} onDone={jest.fn()} />);
	expect(screen.queryByTestId('closure-count-kept')).toBeNull();
});
it('shows the written heading, variance hero and two tiles with the paper open; Done closes', () => {
	const onDone = jest.fn();
	render(<ClosureWritten count={count()} onDone={onDone} />);
	expect(screen.getByTestId('closure-written')).toBeTruthy();
	expect(screen.getByTestId('closure-title').textContent).toContain('Closure 1 written');
	expect(screen.getByTestId('closure-figure-counted').textContent).toBe('£463.30');
	expect(screen.getByTestId('closure-figure-expected').textContent).toBe('£480.80');
	expect(screen.getByTestId('closure-figure-result').textContent).toBe('−£17.50');
	expect(screen.getByTestId('closure-figure-result').parentElement?.textContent).toContain(
		'Variance · short'
	);
	expect(screen.getByTestId('z-preview')).toBeTruthy();
	fireEvent.click(screen.getByTestId('closure-paper'));
	expect(screen.queryByTestId('z-preview')).toBeNull();
	expect(screen.queryByTestId('print-sheet-error')).toBeNull();
	fireEvent.click(screen.getByTestId('closure-done'));
	expect(onDone).toHaveBeenCalledTimes(1);
});
it('acknowledges an automatic print already recorded on the closure', () => {
	const previous = mockClosure;
	mockClosure = { ...mockClosure, printed_at: '2026-09-29T10:01:00Z', print_count: 1 };
	try {
		render(<ClosureWritten count={count()} onDone={jest.fn()} />);
		expect(screen.getByTestId('closure-printed').textContent).toContain('Printed on');
		expect(screen.getByTestId('closure-print').textContent).toBe('Print closure');
	} finally {
		mockClosure = previous;
	}
});
it('opens the print sheet, shows a failure there, then acknowledges a successful print', async () => {
	mockPrint.mockResolvedValueOnce(false);
	render(<ClosureWritten count={count()} onDone={jest.fn()} />);
	mockPrint.mockClear();
	expect(screen.queryByTestId('closure-written-print-sheet')).toBeNull();
	fireEvent.click(screen.getByTestId('closure-print'));
	expect(screen.getByTestId('closure-written-print-sheet')).toBeTruthy();
	expect(mockPrint).not.toHaveBeenCalled();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print closure');
	fireEvent.click(screen.getByTestId('print-sheet-print'));
	await waitFor(() =>
		expect(screen.getByTestId('print-sheet-error').textContent).toBe('Print failed')
	);
	expect(screen.getByTestId('closure-print').textContent).toBe('Print closure');
	fireEvent.click(screen.getByTestId('closure-print'));
	expect(screen.getByTestId('closure-written-print-sheet')).toBeTruthy();
	expect(screen.getByTestId('print-sheet-print').textContent).toBe('Print closure');
	fireEvent.click(screen.getByTestId('print-sheet-print'));
	await waitFor(() => expect(screen.getByTestId('closure-printed')).toBeTruthy());
	expect(screen.queryByTestId('print-sheet-error')).toBeNull();
	expect(mockPrint).toHaveBeenCalledTimes(2);
});
it('follows the server number after acknowledgement', () => {
	const previous = mockClosure;
	try {
		const view = render(<ClosureWritten count={count()} onDone={jest.fn()} />);
		mockClosure = { ...mockClosure, server_number: 4 };
		view.rerender(<ClosureWritten count={count()} onDone={jest.fn()} />);
		expect(screen.getByText('Closure 4 written')).toBeTruthy();
	} finally {
		mockClosure = previous;
	}
});
// Revert: name the title from `server_number ?? number` alone.
it('#4482 S7: the title names the number on the paper, not the one the store filed', () => {
	const closure = { ...mockClosure, number: 9, printed_number: 5 } as never;
	render(<ClosureWritten count={{ ...count(), closure }} onDone={jest.fn()} />);
	expect(screen.getByTestId('closure-title').textContent).toContain('Closure 5 written');
	expect(screen.getByTestId('closure-title').textContent).not.toContain('Closure 9 written');
});
// Reverts, by row: title it by its own printed number (1); by `server_number ?? number` (2).
it.each([
	['another device’s document', 10],
	['the till’s own document', 5],
])('#4482: the title of a superseded row has the number of %s', (_, number) => {
	const numbers = { number: 9, printed_number: 5, server_number: 10 };
	const closure = { ...mockClosure, ...numbers, sync_status: 'superseded' };
	mockReceipt = { closure: { ...closure, number } };
	try {
		render(<ClosureWritten count={{ ...count(), closure: closure as never }} onDone={jest.fn()} />);
		expect(screen.getByText(`Closure ${number} written`)).toBeTruthy();
	} finally {
		mockReceipt = undefined;
	}
});
// Revert: title it from the document the screen opened with.
it('#4482: the closing screen’s title follows the document when the store’s page arrives', () => {
	const numbers = { number: 9, printed_number: 5, server_number: 10 };
	const closure = { ...mockClosure, ...numbers, sync_status: 'superseded' };
	const props = { count: { ...count(), closure: closure as never }, onDone: jest.fn() };
	mockReceipt = { closure: { ...closure, number: 5 } };
	try {
		const view = render(<ClosureWritten {...props} />);
		expect(screen.getByText('Closure 5 written')).toBeTruthy();
		mockReceipt = { closure: { ...closure, number: 10 } };
		view.rerender(<ClosureWritten {...props} />);
		expect(screen.getByText('Closure 10 written')).toBeTruthy();
	} finally {
		mockReceipt = undefined;
	}
});
// Revert: number the incomplete title from the row alone.
it('#4482: an incomplete closure’s title has the number of the document shown', () => {
	const closure = {
		...mockClosure,
		number: 9,
		printed_number: 5,
		server_number: null,
		sync_status: 'superseded',
		breakdowns: { incomplete: { reason: 'missing', final: true } },
	};
	mockReceipt = { closure: { ...closure, number: 10 } };
	try {
		render(<ClosureWritten count={{ ...count(), closure: closure as never }} onDone={jest.fn()} />);
		expect(screen.getByTestId('closure-title').textContent).toContain('Closure 10 · incomplete');
	} finally {
		mockReceipt = undefined;
	}
});
it('keeps blind figures and printing hidden, with a full-height Done', () => {
	render(<ClosureWritten count={{ ...count(), blind: true }} onDone={jest.fn()} />);
	expect(screen.getByTestId('closure-figure-counted')).toBeTruthy();
	expect(screen.queryByTestId('closure-figure-expected')).toBeNull();
	expect(screen.queryByTestId('closure-figure-result')).toBeNull();
	expect(screen.queryByTestId('closure-print')).toBeNull();
	expect(screen.queryByTestId('z-preview')).toBeNull();
	fireEvent.click(screen.getByTestId('closure-paper'));
	expect(screen.queryByTestId('z-preview')).toBeNull();
	expect(screen.getByTestId('closure-done').getAttribute('data-size')).toBe('lg');
});
jest.mock('@wcpos/components/lib/overlay', () => ({
	useOverlay: () => ({ presentation: 'right' }),
	useOverlayPresentation: () => 'right',
}));
jest.mock('@wcpos/components/lib/device', () => ({
	...jest.requireActual('@wcpos/components/lib/device'),
	useIsPhone: () => false,
}));
jest.mock('expo-router', () => ({ router: { back: jest.fn() } }));

jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));

it.each([
	[0, false],
	[1, true],
] as const)('uses print_count %s to select isReprint=%s', (print_count, isReprint) => {
	const previous = mockClosure;
	mockClosure = { ...mockClosure, print_count };
	jest.mocked(useClosureView).mockClear();
	try {
		render(<ClosureWritten count={count()} onDone={jest.fn()} />);
		expect(useClosureView).toHaveBeenCalledWith(mockClosure, { isReprint });
	} finally {
		mockClosure = previous;
	}
});

it("names a register the directory no longer lists from the closure's own record", () => {
	const previous = mockClosure;
	mockClosure = {
		...mockClosure,
		register_id: 'retired',
		breakdowns: { register_name: 'Back till' },
	};
	try {
		render(<ClosureWritten count={count()} onDone={jest.fn()} />);
		fireEvent.click(screen.getByTestId('closure-print'));
		expect(screen.getByText(/^Back till · /)).toBeTruthy();
	} finally {
		mockClosure = previous;
	}
});
