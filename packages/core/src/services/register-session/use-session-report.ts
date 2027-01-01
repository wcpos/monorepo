import * as React from 'react';

import { filter } from 'rxjs';
import { useObservableState } from 'observable-hooks';

import { observeSiteCredentials, PENDING_USER_DB_READ } from '@wcpos/query/user-db';
import { useDocField } from '@wcpos/query';
import { PrinterService } from '@wcpos/printer';
import {
	type ClosureRow,
	readClosure,
	type ReadonlyClosureDocument,
} from '@wcpos/query/register-session';

import { useStoreSession } from '../../contexts/app-state';
import { useT } from '../../contexts/translations';
import { incompleteLine } from './incomplete-line';
import { recordRegisterFact, useRegisterActor } from './audit';
import { useRegisterSession } from './use-register-session';
import { buildClosureDocument, buildXReportDocument, withPrintedNumber } from './closure-document';
import { useClosureDocumentContext } from './use-closure-document-context';
import { useReceiptDocument } from '../../screens/main/receipt/use-receipt-document';
import { useResolvedPrinter } from '../../screens/main/receipt/hooks/use-resolved-printer';

// Existing register-report printer selection, shared by the till and Reports.
export const REPORT_TEMPLATE = { id: 'register-session', output_type: 'escpos', paper_width: null };

export function useSessionReport(
	closure?: ReadonlyClosureDocument | null,
	isReprint = false,
	knownClosure?: ClosureRow,
	previewEnabled = true,
	variant: 'xreport' | 'handover' = 'xreport'
) {
	const actor = useRegisterActor();
	const t = useT();
	const { site, storeDB } = useStoreSession();
	const source = React.useMemo(
		() => observeSiteCredentials(site).pipe(filter((value) => value !== PENDING_USER_DB_READ)),
		[site]
	);
	const cashiers = useObservableState(source, []);
	const { session, expected, blind, binding, movements, salesCount } = useRegisterSession();
	const snapshot = useDocField(closure, (row) => row) ?? knownClosure;
	const { resolvedPrinter } = useResolvedPrinter({ template: REPORT_TEMPLATE });
	const context = useClosureDocumentContext();
	// Built once per change, not per render: the till re-renders through a sale, and every
	// movement's dates go through Intl, which Hermes builds slowly.
	const localReport = React.useMemo(
		() =>
			snapshot
				? buildClosureDocument(snapshot, context)
				: session
					? buildXReportDocument(
							session,
							{
								...context,
								expected: blind ? {} : expected,
								breakdowns: {
									register_name: binding.registerName,
									...(variant === 'handover' ? { cashier_name: actor.name } : {}),
									opened_by_name:
										String(session.opened_by) === actor.id
											? actor.name
											: (cashiers.find((row) => row.id === session.opened_by)?.display_name ??
												String(session.opened_by ?? '')),
									movements,
									transaction_count: salesCount,
								},
							},
							{ handover: variant === 'handover' }
						)
					: undefined,
		[
			snapshot,
			session,
			context,
			blind,
			expected,
			binding.registerName,
			variant,
			actor.id,
			actor.name,
			cashiers,
			movements,
			salesCount,
		]
	);
	const printed_number = snapshot?.printed_number;
	const sync_status = snapshot?.sync_status;
	// A reprint keeps the number on its paper, whatever the store filed it under (#4482).
	const formatReport = React.useCallback(
		(document: Record<string, unknown>) =>
			withPrintedNumber(document, { printed_number, sync_status }),
		[printed_number, sync_status]
	);
	const report = useReceiptDocument({
		autoPrintAllowed: false,
		formatReport: snapshot ? formatReport : undefined,
		documentLine: snapshot ? incompleteLine(snapshot, t, context.formatMoney) : undefined,
		previewEnabled,
		isReprint,
		getLocalClosure: snapshot
			? async () => closure ?? (await readClosure(storeDB, { id: snapshot.id }))
			: undefined,
		document: snapshot
			? `closure:${snapshot.server_closure_id ?? snapshot.id}`
			: session
				? `${variant}:${session.id}`
				: undefined,
		documentReady: snapshot
			? snapshot?.sync_status === 'synced' || snapshot?.sync_status === 'superseded'
			: !!session,
		localReport,
		templateType: 'closure',
		storeId: snapshot?.store_id ?? session?.store_id ?? undefined,
	});
	return {
		...report,
		doc: report,
		print: async () => {
			if ((await report.print()) !== true) throw new Error('reports.reprint_failed');
			if (!snapshot)
				recordRegisterFact({
					kind: 'x-report-dispatched',
					actor,
					sessionId: session?.id,
					registerId: session?.register_id,
				});
			const at = new Date().toISOString();
			return at;
		},
		openDrawer: async () => {
			if (resolvedPrinter?.autoOpenDrawer) {
				await new PrinterService().openDrawer(resolvedPrinter);
				recordRegisterFact({
					kind: 'drawer-dispatched',
					actor,
					sessionId: session?.id,
					registerId: session?.register_id,
				});
			}
		},
	};
}
