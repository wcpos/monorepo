import {
	closureIncomplete,
	closureReleased,
	closureTotalsUnread,
} from '@wcpos/query/register-session';

export function incompleteLine(
	closure: Parameters<typeof closureIncomplete>[0],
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
	return lines.join(' ') || undefined;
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
