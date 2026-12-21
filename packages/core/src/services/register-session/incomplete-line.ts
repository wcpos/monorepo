import { closureIncomplete } from '@wcpos/query/register-session';

export function incompleteLine(
	closure: Parameters<typeof closureIncomplete>[0],
	t: (key: string) => string
) {
	const mark = closureIncomplete(closure);
	if (!mark) return undefined;
	if (mark.reason === 'missing')
		return mark.final
			? t('register.figures_incomplete_missing')
			: t('register.figures_incomplete_loading');
	return mark.final
		? t('register.figures_incomplete_no_answer')
		: t('register.figures_incomplete_unconfirmed');
}
