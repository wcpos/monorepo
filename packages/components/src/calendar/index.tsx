import * as React from 'react';

import { retryableLazy } from '../lib/retryable-lazy';
export type { DateRange } from './calendar-impl';
// Exported so the web till can download the date pickers before it goes offline.
export const loadCalendar = () => import('./calendar-impl');
const CalendarImpl = retryableLazy(() => loadCalendar().then((m) => ({ default: m.Calendar })));
export function Calendar(props: React.ComponentProps<typeof CalendarImpl>) {
	return (
		<React.Suspense fallback={null}>
			<CalendarImpl {...props} />
		</React.Suspense>
	);
}

const DayCalendarImpl = retryableLazy(() =>
	loadCalendar().then((m) => ({ default: m.DayCalendar }))
);
export function DayCalendar(props: React.ComponentProps<typeof DayCalendarImpl>) {
	return (
		<React.Suspense fallback={null}>
			<DayCalendarImpl {...props} />
		</React.Suspense>
	);
}
