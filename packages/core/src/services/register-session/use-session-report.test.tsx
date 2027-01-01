/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';
import { NEVER } from 'rxjs';

import { buildXReportDocument, type ClosureContext } from './closure-document';
import { useSessionReport } from './use-session-report';
import { useReceiptDocument } from '../../screens/main/receipt/use-receipt-document';

const mockAppState = {
	site: {},
	storeDB: {},
	wpCredentials: { id: 7, display_name: 'Alex' },
};
jest.mock('../../contexts/app-state', () => ({
	useAppState: () => mockAppState,
	useStoreSession: () => mockAppState,
}));
jest.mock('@wcpos/query', () => ({
	useDocField: <T,>(row: T, select: (value: T) => unknown) => (row ? select(row) : undefined),
}));
// The cashier list stays unanswered: its arrival is an input change of its own.
jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	observeSiteCredentials: () => NEVER,
}));
jest.mock('@wcpos/query/register-session', () => ({
	closureReleased: jest.requireActual('@wcpos/query/register-session').closureReleased,
	closureIncomplete: jest.requireActual('@wcpos/query/register-session').closureIncomplete,
	closureTotalsUnread: jest.requireActual('@wcpos/query/register-session').closureTotalsUnread,
	readClosure: jest.fn(),
	recordRegisterFact: jest.fn(),
}));
jest.mock('../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../jest/translate').createTestT(),
}));
jest.mock('@wcpos/printer', () => ({ PrinterService: jest.fn() }));
// The document context, one object until an input changes. In the app the React Compiler keeps
// the real hook's result stable this way; under ts-jest (no compiler) it is new on every render.
const contextFor = (locale: string): ClosureContext => ({
	store: { name: 'Shop', address_lines: [] },
	currency: 'USD',
	timezone: 'UTC',
	locale,
	printedAt: '2026-09-11T10:00:30.000Z',
	formatMoney: (value) => (value === '' ? '' : `$${Number(value).toFixed(2)}`),
	i18n: {},
});
let mockContext = contextFor('en-US');
jest.mock('./use-closure-document-context', () => ({
	useClosureDocumentContext: () => mockContext,
}));
// The register's drawer read: one emission is one set of objects, whatever re-renders.
const mockDrawer: { session: object; expected: object; movements: object[] } = {
	session: {
		id: 's1',
		register_id: 'r1',
		store_id: 1,
		opened_by: 7,
		opened_at_gmt: '2026-09-11T08:00:00Z',
	},
	expected: { cash: '100.0000' },
	movements: [],
};
jest.mock('./use-register-session', () => ({
	useRegisterSession: () => ({
		...mockDrawer,
		blind: false,
		binding: { registerName: 'Front' },
		salesCount: 3,
	}),
}));
jest.mock('../../screens/main/receipt/hooks/use-resolved-printer', () => ({
	useResolvedPrinter: () => ({ resolvedPrinter: null }),
}));
jest.mock('../../screens/main/receipt/use-receipt-document', () => ({
	useReceiptDocument: jest.fn(() => ({ print: jest.fn() })),
}));
jest.mock('./closure-document', () => {
	const actual = jest.requireActual('./closure-document');
	return { ...actual, buildXReportDocument: jest.fn(actual.buildXReportDocument) };
});
const build = jest.mocked(buildXReportDocument);

beforeEach(() => {
	build.mockClear();
	mockContext = contextFor('en-US');
	mockDrawer.movements = [];
});

it('P4: the session card passes a known closure’s notice and clears it for an X-report', () => {
	const closure = {
		id: 'c',
		number: 2,
		sync_status: 'synced',
		breakdowns: { incomplete: { reason: 'missing', final: true } },
	};
	const view = renderHook(
		(closed) => useSessionReport(null, true, closed ? (closure as never) : undefined),
		{
			initialProps: true,
		}
	);
	expect(useReceiptDocument).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: 'closure:c',
			documentLine: 'Some sales of this session are missing, so these figures are incomplete.',
		})
	);
	view.rerender(false);
	expect(useReceiptDocument).toHaveBeenLastCalledWith(
		expect.objectContaining({ document: 'xreport:s1', documentLine: undefined })
	);
});

// Revert: leave out `formatReport` or the number line here, or build the function on every render.
it('#4482 D12: a closure printed 5 and filed 6 prints with 5 and names both', () => {
	const closure = {
		id: 'c',
		number: 6,
		server_number: 6,
		printed_number: 5,
		sync_status: 'synced',
	};
	const { rerender } = renderHook(() => useSessionReport(null, true, closure as never));
	const first = jest.mocked(useReceiptDocument).mock.lastCall![0];
	rerender();
	const { formatReport, documentLine } = jest.mocked(useReceiptDocument).mock.lastCall![0];
	expect(formatReport).toBe(first.formatReport);
	expect(documentLine).toBe('Closure #6 was printed as #5');
	expect(formatReport!({ closure: { number: 6 }, fiscal: { receipt_number: '6' } })).toEqual({
		closure: { number: 5 },
		fiscal: { receipt_number: '5' },
	});
});

// Revert: leave `sync_status` out of what `formatReport` passes on.
it('#4482 T6: a superseded closure leaves the store’s document its number', () => {
	const closure = { id: 'c', number: 9, printed_number: 5, sync_status: 'superseded' };
	renderHook(() => useSessionReport(null, true, closure as never));
	const { formatReport, documentLine } = jest.mocked(useReceiptDocument).mock.lastCall![0];
	expect(documentLine).toBeUndefined();
	expect(formatReport!({ closure: { number: 3 } })).toEqual({ closure: { number: 3 } });
});

// Revert: give the `formatReport` callback `[]` as its dependency list.
it('#4482 T6: the next closure does not get the number of the one before', () => {
	const printed = {
		id: 'c',
		number: 6,
		server_number: 6,
		printed_number: 5,
		sync_status: 'synced',
	};
	const next = { ...printed, id: 'd', number: 10, server_number: 10, printed_number: null };
	const { rerender } = renderHook((closure) => useSessionReport(null, true, closure as never), {
		initialProps: printed as object,
	});
	rerender(next);
	const { document, formatReport } = jest.mocked(useReceiptDocument).mock.lastCall![0];
	expect(document).toBe('closure:d');
	expect(formatReport!({ closure: { number: 10 } })).toEqual({ closure: { number: 10 } });
});

// Revert: leave `sync_status` out of the `formatReport` callback's dependency list.
it('#4482: a closure superseded while its report is open gives the store’s number back', () => {
	const synced = { id: 'c', number: 9, server_number: 9, printed_number: 5, sync_status: 'synced' };
	const { rerender } = renderHook((closure) => useSessionReport(null, true, closure as never), {
		initialProps: synced as object,
	});
	rerender({ ...synced, server_number: 10, sync_status: 'superseded' });
	const { formatReport } = jest.mocked(useReceiptDocument).mock.lastCall![0];
	expect(formatReport!({ closure: { number: 10 } })).toEqual({ closure: { number: 10 } });
});

it.each(['xreport', 'handover'] as const)('#4482 D13: a %s has no number to keep', (variant) => {
	renderHook(() => useSessionReport(undefined, false, undefined, true, variant));
	expect(useReceiptDocument).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: `${variant}:s1`,
			formatReport: undefined,
			documentLine: undefined,
		})
	);
});

// Revert: build the X report on every render again (drop the useMemo in use-session-report.ts).
it('builds the X report once across re-renders with unchanged inputs', () => {
	const { rerender } = renderHook(() => useSessionReport());
	for (let i = 0; i < 10; i++) rerender();
	expect(build).toHaveBeenCalledTimes(1);
});

it('rebuilds the X report for a new movement', () => {
	const { rerender } = renderHook(() => useSessionReport());
	mockDrawer.movements = [
		{ id: 'm1', type: 'paid_in', amount: '5.0000', created_at_gmt: '2026-09-11 09:00:00' },
	];
	rerender();
	rerender();
	expect(build).toHaveBeenCalledTimes(2);
	expect(build.mock.calls[1][1].breakdowns?.movements).toBe(mockDrawer.movements);
});

it('rebuilds the X report for a locale change', () => {
	const { rerender } = renderHook(() => useSessionReport());
	mockContext = contextFor('fr-FR');
	rerender();
	rerender();
	expect(build).toHaveBeenCalledTimes(2);
	expect(build.mock.calls[1][1].locale).toBe('fr-FR');
});
