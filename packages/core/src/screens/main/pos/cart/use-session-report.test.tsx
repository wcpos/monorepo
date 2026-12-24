/** @jest-environment jsdom */
import { of } from 'rxjs';
import { renderHook } from '@testing-library/react';

import * as audit from '../../../../services/register-session/audit';
import { useSessionReport } from '../../../../services/register-session/use-session-report';

const mockSite = { populate$: () => of([{ id: 8, display_name: 'Alex' }]) };
let mockOpenedBy = 8;

jest.mock('@wcpos/query/user-db', () => ({
	...jest.requireActual('@wcpos/query/user-db'),
	observeSiteCredentials: (site: { populate$: (key: string) => never }) =>
		jest.requireActual('rxjs').defer(() => site.populate$('wp_credentials')),
}));
jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => ({ store: { name: 'Shop', currency: 'GBP' }, site: {} }),
	useStoreSession: () => ({
		site: mockSite,
		wpCredentials: { id: 7, display_name: 'Pat', username: 'pat' },
	}),
}));
jest.mock('../../../../hooks/use-store-day', () => ({
	useStoreDay: () => ({ timezone: 'UTC' }),
	useViewedStore: () => undefined,
}));
jest.mock('../../../../hooks/use-locale', () => ({ useLocale: () => ({ code: 'en-GB' }) }));
// Revert: route till reports through the report fallback instead of the shared closure envelope.
const recordFact = jest.spyOn(audit, 'recordRegisterFact');
jest.mock('../contexts/overlay-side', () => ({ usePanelSide: () => 'right' }));
let mockAutoOpen = false;
const mockOpenDrawer = jest.fn(async () => undefined);
const print = jest.fn<Promise<boolean | undefined>, []>(async () => true);
const documentHook = jest.fn(() => ({ print }));
jest.mock('../../receipt/use-receipt-document', () => ({
	useReceiptDocument: (...args: unknown[]) => documentHook(...(args as [])),
}));
jest.mock('../../receipt/hooks/use-resolved-printer', () => ({
	useResolvedPrinter: () => ({ resolvedPrinter: { autoOpenDrawer: mockAutoOpen } }),
}));
jest.mock('@wcpos/printer', () => ({
	PrinterService: class {
		openDrawer = mockOpenDrawer;
	},
}));
jest.mock('@wcpos/components/input', () => ({ Input: () => null }));
jest.mock('@wcpos/components/button', () => ({ Button: () => null }));
jest.mock('@wcpos/components/text', () => ({ Text: () => null }));
jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));
jest.mock('../../../../contexts/translations', () => ({
	useT: () => jest.requireActual('../../../../../jest/translate').createTestT(),
}));
jest.mock('../../hooks/use-currency-format', () => ({
	useCurrencyFormat: () => ({ format: (value: number) => `£${value.toFixed(2)}` }),
}));
jest.mock('../../../../services/register-session/use-register-session', () => ({
	useRegisterSession: () => ({
		session: { id: 's', register_id: 'r', opened_by: mockOpenedBy },
		expected: { cash: '155' },
		blind: false,
		binding: { registerName: 'Front' },
	}),
}));
beforeEach(() => {
	jest.clearAllMocks();
	mockAutoOpen = false;
	mockOpenedBy = 8;
});
it('P4: a marked till closure passes its notice to the print document', async () => {
	const closure = {
		id: 's',
		number: 1,
		sync_status: 'pending',
		breakdowns: { incomplete: { reason: 'no_answer', final: false } },
	};
	const view = renderHook(() => useSessionReport(closure as never));
	await view.result.current.print();
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: 'closure:s',
			documentLine: 'The store has not confirmed these figures yet.',
		})
	);
});

it('routes X to the session document with the panel figures as offline data', async () => {
	const view = renderHook(() => useSessionReport());
	await view.result.current.print();
	expect(recordFact).toHaveBeenCalledWith({
		actor: { id: '7', name: 'Pat' },
		...{ kind: 'x-report-dispatched', sessionId: 's', registerId: 'r' },
	});
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: 'xreport:s',
			localReport: expect.objectContaining({
				closure: expect.objectContaining({
					expected: { cash: '155' },
					breakdowns: expect.objectContaining({
						labels: expect.objectContaining({ opened_by_name: 'Alex' }),
					}),
				}),
				i18n: expect.objectContaining({ x_report: 'X-report', closure: 'Closure' }),
				fiscal: expect.objectContaining({
					document_type: 'xreport',
					receipt_number: '',
					is_closure_document: true,
				}),
			}),
		})
	);
});
// Revert: count in the till wrapper as well as the document print path.
it('prints the persisted closure without duplicating the document print bookkeeping', async () => {
	let data = {
		id: 's',
		number: 1,
		counted: { cash: '150' },
		till_expected: { cash: '155' },
		variance: { cash: '-5' },
		unsynced_count: 2,
		sync_status: 'pending',
		print_count: 0,
		printed_at: null as string | null,
	};
	const closure = {
		getLatest: () => data,
		id: 's',
		incrementalModify: async (modify: (row: typeof data) => typeof data) => {
			data = modify(data);
		},
	};
	const view = renderHook(() => useSessionReport(closure as never));
	print.mockRejectedValueOnce(new Error('paper'));
	await expect(view.result.current.print()).rejects.toThrow('paper');
	expect(data.printed_at).toBeNull();
	const at = await view.result.current.print();
	expect(at).toEqual(expect.any(String));
	expect(data).toMatchObject({ printed_at: null, print_count: 0 });
	expect(recordFact).not.toHaveBeenCalled();
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: 'closure:s',
			documentReady: false,
			localReport: expect.objectContaining({
				closure: expect.objectContaining({ unsynced_count: 2 }),
			}),
		})
	);
});

it('does not write an additional local marker after the document path succeeds', async () => {
	const incrementalModify = jest.fn().mockRejectedValue(new Error('disk write'));
	const closure = { id: 's', number: 1, print_count: 0, incrementalModify };
	const view = renderHook(() => useSessionReport(closure as never));
	await expect(view.result.current.print()).resolves.toEqual(expect.any(String));
	expect(incrementalModify).not.toHaveBeenCalled();
});
it('loads a superseded closure from its authoritative server document', () => {
	const closure = {
		id: 's',
		server_closure_id: 'winner',
		number: 1,
		server_number: 4,
		sync_status: 'superseded',
	};
	renderHook(() => useSessionReport(closure as never));
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: 'closure:winner',
			documentReady: true,
			templateType: 'closure',
			localReport: expect.objectContaining({
				fiscal: expect.objectContaining({ receipt_number: '4' }),
			}),
		})
	);
});

it('logs the no-sale drawer kick only when dispatched successfully', async () => {
	const view = renderHook(() => useSessionReport());
	await view.result.current.openDrawer();
	expect(recordFact).not.toHaveBeenCalled();
	mockAutoOpen = true;
	view.rerender();
	mockOpenDrawer.mockRejectedValueOnce(new Error('printer'));
	await expect(view.result.current.openDrawer()).rejects.toThrow('printer');
	expect(recordFact).not.toHaveBeenCalled();
	await view.result.current.openDrawer();
	expect(recordFact).toHaveBeenCalledWith({
		actor: { id: '7', name: 'Pat' },
		...{ kind: 'drawer-dispatched', sessionId: 's', registerId: 'r' },
	});
});

it('does not report an X-report when dispatch fails', async () => {
	const view = renderHook(() => useSessionReport());
	print.mockRejectedValueOnce(new Error('paper'));
	await expect(view.result.current.print()).rejects.toThrow('paper');
	expect(recordFact).not.toHaveBeenCalled();
});

// Revert: throw hard-coded English instead of the print-failure translation key.
it.each([false, undefined])(
	'does not log an X-report without explicit dispatch success (%s)',
	async (outcome) => {
		const view = renderHook(() => useSessionReport());
		print.mockResolvedValueOnce(outcome);
		await expect(view.result.current.print()).rejects.toThrow('reports.reprint_failed');
		expect(recordFact).not.toHaveBeenCalled();
	}
);

it('does not mark a closure printed when the print layer silently fails', async () => {
	const incrementalModify = jest.fn();
	const closure = { id: 's', number: 1, print_count: 0, incrementalModify };
	const view = renderHook(() => useSessionReport(closure as never));
	print.mockResolvedValueOnce(undefined);
	await expect(view.result.current.print()).rejects.toThrow('reports.reprint_failed');
	expect(incrementalModify).not.toHaveBeenCalled();
	expect(recordFact).not.toHaveBeenCalled();
});

// Revert: treat a loaded closure row without an RxDocument as an X-report.
it('uses the same closure print path for a loaded history row', async () => {
	const row = require('../../../../services/register-session/__fixtures__/closure-local-row.json');
	const view = renderHook(() => useSessionReport(null, true, row));
	await view.result.current.print();
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: `closure:${row.server_closure_id ?? row.id}`,
			isReprint: true,
			localReport: expect.objectContaining({
				fiscal: expect.objectContaining({ document_type: 'closure' }),
			}),
		})
	);
	expect(recordFact).not.toHaveBeenCalled();
});

// Revert: skip the credential directory, or lose the unknown opener's id.
it.each([
	[8, 'Alex'],
	[7, 'Pat'],
	[99, '99'],
])('uses the original opener label %s in the offline X-report', (openedBy, name) => {
	mockOpenedBy = Number(openedBy);
	renderHook(() => useSessionReport());
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({
			localReport: expect.objectContaining({
				closure: expect.objectContaining({
					breakdowns: expect.objectContaining({
						labels: expect.objectContaining({ opened_by_name: name }),
					}),
				}),
			}),
		})
	);
});

// A hand-over must request its server form and carry the same flag and actor offline.
it('routes a hand-over to its server document and local form, retaining the X-report fact', async () => {
	const view = renderHook(() => useSessionReport(undefined, false, undefined, true, 'handover'));
	expect(documentHook).toHaveBeenLastCalledWith(
		expect.objectContaining({
			document: 'handover:s',
			localReport: expect.objectContaining({
				fiscal: expect.objectContaining({
					is_handover: true,
					is_x_report: true,
					document_type: 'handover',
				}),
				closure: expect.objectContaining({
					breakdowns: expect.objectContaining({
						labels: expect.objectContaining({ cashier_name: 'Pat', opened_by_name: 'Alex' }),
					}),
				}),
			}),
		})
	);
	await view.result.current.print();
	expect(recordFact).toHaveBeenCalledWith({
		kind: 'x-report-dispatched',
		actor: { id: '7', name: 'Pat' },
		sessionId: 's',
		registerId: 'r',
	});
});
