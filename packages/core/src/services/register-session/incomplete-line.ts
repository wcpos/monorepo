import get from 'lodash/get';

import {
	closureIncomplete,
	closureReleased,
	type ClosureRow,
	closureTotalsUnread,
} from '@wcpos/query/register-session';

type Closure = Partial<ClosureRow> | null | undefined;

/** Names both numbers once the store has filed it under another than its paper's (#4482). */
export function printedAsLine(closure: Closure, t: Parameters<typeof incompleteLine>[1]) {
	const { number, server_number, printed_number, sync_status = 'synced' } = closure ?? {};
	// A superseded row's `server_number` is another device's closure, not this paper's.
	if (sync_status === 'superseded') return undefined;
	const filed = server_number ?? (sync_status === 'synced' ? number : null);
	if (printed_number == null || filed == null || filed === printed_number) return undefined;
	const values = { number: String(filed), printed_number: String(printed_number) };
	return t('health.registers.closure_conflict_row', values);
}

/** The number of the paper that is shown: a superseded row may show another device's closure (#4482). */
export function titleNumber(row: ClosureRow, document: unknown): number {
	const shown = row.sync_status === 'superseded' ? get(document, 'closure.number') : null;
	return shown ?? row.printed_number ?? row.server_number ?? row.number;
}

export function incompleteLine(
	closure: Closure,
	t: (key: string, values?: Record<string, string>) => string,
	format: (amount: string) => string
) {
	const lines = closureReleased(closure)
		.filter((r) => !r.counted)
		.map((r) => {
			if (r.amount === null) {
				return r.kind === 'payment'
					? t('register.closure_released_payment_no_amount', { order: r.order_number })
					: t('register.closure_released_change_no_amount', { order: r.order_number });
			}
			const values = { amount: format(r.amount), order: r.order_number };
			return r.kind === 'payment'
				? t('register.closure_released_payment', values)
				: t('register.closure_released_change', values);
		});
	const notice = markText(closureIncomplete(closure), t);
	if (notice) lines.push(notice);
	if (closureTotalsUnread(closure)) lines.push(t('register.running_total_not_checked'));
	// The paper names the store's number before anything else (#4482).
	return [printedAsLine(closure, t), ...lines].filter(Boolean).join(' ') || undefined;
}

function markText(mark: ReturnType<typeof closureIncomplete>, t: (key: string) => string) {
	if (!mark) return undefined;
	if (mark.reason === 'payment') return t('register.figures_not_final_payment');
	if (mark.reason === 'sale') return t('register.figures_not_final_sale');
	if (mark.reason === 'missing')
		return mark.final
			? t('register.figures_incomplete_missing')
			: t('register.figures_incomplete_loading');
	return mark.final
		? t('register.figures_incomplete_no_answer')
		: t('register.figures_incomplete_unconfirmed');
}
