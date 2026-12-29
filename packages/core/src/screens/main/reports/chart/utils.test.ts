// utils.test.ts
//
// TIMEZONE HANDLING:
// ==================
// In production, order.date_created_gmt is a UTC string that gets converted to local time
// via convertUTCStringToLocalDate. The dateRange also comes from UTC strings converted
// to local time via the same function (in the reports context).
//
// For these tests, we use a simple mock that treats the timestamp as-is. This is safe
// because both dateRange and order dates use the same conversion, so the aggregation
// logic is tested correctly regardless of timezone.
//
// The actual UTC->local conversion is tested separately in use-local-date tests.

import * as React from 'react';

import { renderToStaticMarkup } from 'react-dom/server';
import { format } from 'date-fns/format';

import { QueryStateProvider } from '../../../../query';
import {
	ReportsComparison,
	ReportsProvider,
	ReportsScopeProvider,
	useReportsData,
} from '../context';
import { DEVICE_ZONE } from '../../../../hooks/use-store-day';
import {
	aggregateComparison,
	aggregateData,
	determineInterval,
	generateAllDates,
	getEffectiveDailyRange,
	getNiceMinuteInterval,
	getOrderTimeBounds,
} from './utils';

import type { DateRange, OrderPayload } from '../context';

jest.mock('../../../../contexts/app-state', () => ({
	useAppState: () => ({ store: { id: 9, timezone: 'Europe/London' } }),
}));
// The decoded `store: '9'` filter of the rendered case below; the decoding has its own tests.
jest.mock('../scope', () => ({ useReportsFilterScope: () => ({ storeId: 9 }) }));
jest.mock('../use-report-cashier-names', () => ({
	useReportCashierNames: () => ({ names: {}, ready: true }),
}));
jest.mock('@wcpos/query', () => ({
	useDocField: (
		source: Record<string, unknown> | undefined,
		select: (value: Record<string, unknown>) => unknown
	) => source && select(source),
}));

// Simple mock - treats timestamps as-is (consistent with how dateRange is created in tests)
jest.mock('../../../../hooks/use-local-date', () => ({
	convertUTCStringToLocalDate: (dateString: string) => new Date(dateString),
	convertLocalDateToUTCString: (date: Date) => date.toISOString(),
}));

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

describe('Chart Utils', () => {
	describe('getNiceMinuteInterval', () => {
		it('should return 30 for spans <= 6 hours (360 min / 12 = 30)', () => {
			expect(getNiceMinuteInterval(360)).toBe(30);
			expect(getNiceMinuteInterval(300)).toBe(30);
			expect(getNiceMinuteInterval(180)).toBe(30);
		});

		it('should return 60 for spans around 7-12 hours', () => {
			expect(getNiceMinuteInterval(420)).toBe(60); // 7 hours, needs 35 min intervals -> 60
			expect(getNiceMinuteInterval(720)).toBe(60); // 12 hours, needs 60 min intervals -> 60
		});

		it('should return 90 for spans around 13-18 hours', () => {
			expect(getNiceMinuteInterval(780)).toBe(90); // 13 hours, needs 65 min -> 90
			expect(getNiceMinuteInterval(1080)).toBe(90); // 18 hours, needs 90 min -> 90
		});

		it('should return 120 for spans around 19-24 hours', () => {
			expect(getNiceMinuteInterval(1140)).toBe(120); // 19 hours, needs 95 min -> 120
			expect(getNiceMinuteInterval(1440)).toBe(120); // 24 hours, needs 120 min -> 120
		});

		it('should return 30 for zero or negative spans', () => {
			expect(getNiceMinuteInterval(0)).toBe(30);
			expect(getNiceMinuteInterval(-100)).toBe(30);
		});

		it('should return 360 (6 hours) for very large spans', () => {
			expect(getNiceMinuteInterval(5000)).toBe(360);
		});
	});

	describe('getOrderTimeBounds', () => {
		it('should return null for empty orders array', () => {
			expect(getOrderTimeBounds([])).toBeNull();
		});

		it('should return null if no orders have valid dates', () => {
			const orders = [
				{ date_created_gmt: null },
				{ date_created_gmt: undefined },
			] as OrderPayload[];
			expect(getOrderTimeBounds(orders)).toBeNull();
		});

		it('should return earliest and latest order times', () => {
			const orders = [
				{ date_created_gmt: '2023-01-01T10:30:00' },
				{ date_created_gmt: '2023-01-01T08:00:00' },
				{ date_created_gmt: '2023-01-01T14:45:00' },
			] as OrderPayload[];

			const bounds = getOrderTimeBounds(orders);
			expect(bounds).not.toBeNull();
			expect(bounds!.earliest).toEqual(new Date('2023-01-01T08:00:00'));
			expect(bounds!.latest).toEqual(new Date('2023-01-01T14:45:00'));
		});

		it('should handle single order', () => {
			const orders = [{ date_created_gmt: '2023-01-01T12:00:00' }] as OrderPayload[];

			const bounds = getOrderTimeBounds(orders);
			expect(bounds).not.toBeNull();
			expect(bounds!.earliest).toEqual(new Date('2023-01-01T12:00:00'));
			expect(bounds!.latest).toEqual(new Date('2023-01-01T12:00:00'));
		});
	});

	describe('getEffectiveDailyRange', () => {
		it('should return full day when no orders', () => {
			const dateRange: DateRange = {
				start: new Date('2023-01-01T00:00:00'),
				end: new Date('2023-01-01T23:59:59'),
			};

			const result = getEffectiveDailyRange(dateRange, [], zone);

			expect(result.start).toEqual(new Date('2023-01-01T00:00:00'));
			expect(result.end.getHours()).toBe(23);
		});

		it('should trim to order bounds (expanded to hour boundaries)', () => {
			const orders = [
				{ date_created_gmt: '2023-01-01T10:30:00' },
				{ date_created_gmt: '2023-01-01T14:15:00' },
			] as OrderPayload[];

			const dateRange: DateRange = {
				start: new Date('2023-01-01T00:00:00'),
				end: new Date('2023-01-01T23:59:59'),
			};

			const result = getEffectiveDailyRange(dateRange, orders, zone);

			// Should expand to 10:00 - 15:00 (hour boundaries: start of earliest hour, 1hr after latest hour)
			expect(result.start).toEqual(new Date('2023-01-01T10:00:00'));
			expect(result.end).toEqual(new Date('2023-01-01T15:00:00'));
		});
	});

	describe('determineInterval', () => {
		it('should return months interval when difference in days > 30', () => {
			const startDate = new Date('2023-01-01T00:00:00');
			const endDate = new Date('2023-03-01T00:00:00');
			const result = determineInterval(startDate, endDate);
			expect(result).toEqual({
				keyFormat: 'yyyy-MM',
				labelFormat: 'MMM yyyy',
				interval: 'months',
			});
		});

		it('should return days interval with day name and number when difference is 8-30 days', () => {
			const startDate = new Date('2023-01-01T00:00:00');
			const endDate = new Date('2023-01-15T00:00:00');
			const result = determineInterval(startDate, endDate);
			expect(result).toEqual({
				keyFormat: 'yyyy-MM-dd',
				labelFormat: 'EEE d',
				interval: 'days',
			});
		});

		it('should return days interval with day name, number and month when difference is 2-7 days', () => {
			const startDate = new Date('2023-01-01T00:00:00');
			const endDate = new Date('2023-01-03T00:00:00');
			const result = determineInterval(startDate, endDate);
			expect(result).toEqual({
				keyFormat: 'yyyy-MM-dd',
				labelFormat: 'EEE d MMM',
				interval: 'days',
			});
		});

		it('should return minutes interval with 120min step for full day (24 hours)', () => {
			const startDate = new Date('2023-01-01T00:00:00');
			const endDate = new Date('2023-01-01T23:59:59');
			const result = determineInterval(startDate, endDate);
			expect(result).toEqual({
				keyFormat: 'yyyy-MM-dd HH:mm',
				labelFormat: 'HH:mm',
				interval: 'minutes',
				minuteStep: 120,
			});
		});

		it('should return minutes interval with 30min step for short spans (< 6 hours)', () => {
			const startDate = new Date('2023-01-01T10:00:00');
			const endDate = new Date('2023-01-01T14:00:00');
			const result = determineInterval(startDate, endDate);
			expect(result).toEqual({
				keyFormat: 'yyyy-MM-dd HH:mm',
				labelFormat: 'HH:mm',
				interval: 'minutes',
				minuteStep: 30,
			});
		});
	});

	describe('generateAllDates', () => {
		it('should generate all months between two dates', () => {
			const startDate = new Date(2023, 0, 1);
			const endDate = new Date(2023, 2, 1);
			const dates = generateAllDates(startDate, endDate, 'months', undefined, zone);
			expect(dates.map((d) => format(d, 'yyyy-MM'))).toEqual(['2023-01', '2023-02', '2023-03']);
		});

		it('should generate all days between two dates', () => {
			const startDate = new Date(2023, 0, 1);
			const endDate = new Date(2023, 0, 3);
			const dates = generateAllDates(startDate, endDate, 'days', undefined, zone);
			expect(dates.map((d) => format(d, 'yyyy-MM-dd'))).toEqual([
				'2023-01-01',
				'2023-01-02',
				'2023-01-03',
			]);
		});

		it('should generate 30-minute intervals', () => {
			const startDate = new Date(2023, 0, 1, 10, 0);
			const endDate = new Date(2023, 0, 1, 12, 0);
			const dates = generateAllDates(startDate, endDate, 'minutes', 30, zone);
			// Uses < condition, so endpoint is excluded
			expect(dates.map((d) => format(d, 'HH:mm'))).toEqual(['10:00', '10:30', '11:00', '11:30']);
		});

		it('should generate 60-minute (hourly) intervals', () => {
			const startDate = new Date(2023, 0, 1, 10, 0);
			const endDate = new Date(2023, 0, 1, 14, 0);
			const dates = generateAllDates(startDate, endDate, 'minutes', 60, zone);
			// Uses < condition, so endpoint is excluded
			expect(dates.map((d) => format(d, 'HH:mm'))).toEqual(['10:00', '11:00', '12:00', '13:00']);
		});

		it('should generate 120-minute (2 hour) intervals', () => {
			const startDate = new Date(2023, 0, 1, 0, 0);
			const endDate = new Date(2023, 0, 1, 8, 0);
			const dates = generateAllDates(startDate, endDate, 'minutes', 120, zone);
			// Uses < condition, so endpoint is excluded
			expect(dates.map((d) => format(d, 'HH:mm'))).toEqual(['00:00', '02:00', '04:00', '06:00']);
		});
	});

	describe('aggregateData', () => {
		it('matches the device IANA zone when using the device sentinel', () => {
			const orders = [
				{ date_created_gmt: '2023-01-01T10:15:00', total: '100', total_tax: '10' },
				{ date_created_gmt: '2023-01-01T12:45:00', total: '200', total_tax: '20' },
			] as OrderPayload[];
			const range = {
				start: new Date(2023, 0, 1),
				end: new Date(2023, 0, 1, 23, 59, 59, 999),
			};
			expect(aggregateData(orders, range, undefined, DEVICE_ZONE)).toEqual(
				aggregateData(orders, range, undefined, zone)
			);
		});

		it('should aggregate orders over months', () => {
			const orders = [
				{ date_created_gmt: '2023-01-15T00:00:00', total: '100', total_tax: '10' },
				{ date_created_gmt: '2023-01-20T00:00:00', total: '200', total_tax: '20' },
				{ date_created_gmt: '2023-02-10T00:00:00', total: '150', total_tax: '15' },
				{ date_created_gmt: '2023-03-05T00:00:00', total: '120', total_tax: '12' },
			] as OrderPayload[];

			const dateRange: DateRange = {
				start: new Date('2023-01-01T00:00:00'),
				end: new Date('2023-03-31T00:00:00'),
			};

			const result = aggregateData(orders, dateRange, undefined, zone);

			expect(result).toHaveLength(3);
			expect(result[0]).toMatchObject({
				key: new Date('2023-01-01T00:00:00').getTime(),
				label: 'Jan 2023',
				total: 300,
				order_count: 2,
			});
			expect(result[1]).toMatchObject({
				key: new Date('2023-02-01T00:00:00').getTime(),
				label: 'Feb 2023',
				total: 150,
				order_count: 1,
			});
			expect(result[2]).toMatchObject({
				key: new Date('2023-03-01T00:00:00').getTime(),
				label: 'Mar 2023',
				total: 120,
				order_count: 1,
			});
		});

		it('should fill in missing months with zeros', () => {
			const orders = [
				{ date_created_gmt: '2023-01-15T00:00:00', total: '100', total_tax: '10' },
				{ date_created_gmt: '2023-03-05T00:00:00', total: '120', total_tax: '12' },
			] as OrderPayload[];

			const dateRange: DateRange = {
				start: new Date('2023-01-01T00:00:00'),
				end: new Date('2023-03-31T00:00:00'),
			};

			const result = aggregateData(orders, dateRange, undefined, zone);

			expect(result).toHaveLength(3);
			expect(result[0]).toMatchObject({
				key: new Date('2023-01-01T00:00:00').getTime(),
				total: 100,
				order_count: 1,
			});
			expect(result[1]).toMatchObject({
				key: new Date('2023-02-01T00:00:00').getTime(),
				total: 0,
				order_count: 0,
			});
			expect(result[2]).toMatchObject({
				key: new Date('2023-03-01T00:00:00').getTime(),
				total: 120,
				order_count: 1,
			});
		});

		it('should aggregate orders over days with day name and number for 8-30 day range', () => {
			const orders = [
				{ date_created_gmt: '2023-01-01T00:00:00', total: '100', total_tax: '10' },
				{ date_created_gmt: '2023-01-01T12:00:00', total: '200', total_tax: '20' },
				{ date_created_gmt: '2023-01-05T00:00:00', total: '150', total_tax: '15' },
				{ date_created_gmt: '2023-01-10T00:00:00', total: '120', total_tax: '12' },
			] as OrderPayload[];

			const dateRange: DateRange = {
				start: new Date('2023-01-01T00:00:00'),
				end: new Date('2023-01-10T00:00:00'),
			};

			const result = aggregateData(orders, dateRange, undefined, zone);

			expect(result).toHaveLength(10);
			expect(result[0]).toMatchObject({
				key: new Date('2023-01-01T00:00:00').getTime(),
				label: 'Sun 1',
				total: 300,
				order_count: 2,
			});
			expect(result[4]).toMatchObject({
				key: new Date('2023-01-05T00:00:00').getTime(),
				label: 'Thu 5',
				total: 150,
				order_count: 1,
			});
			expect(result[9]).toMatchObject({
				key: new Date('2023-01-10T00:00:00').getTime(),
				label: 'Tue 10',
				total: 120,
				order_count: 1,
			});
		});

		it('should aggregate orders over days with day name, number and month for 2-7 day range', () => {
			const orders = [
				{ date_created_gmt: '2023-01-02T00:00:00', total: '100', total_tax: '10' }, // Monday
				{ date_created_gmt: '2023-01-03T00:00:00', total: '200', total_tax: '20' }, // Tuesday
				{ date_created_gmt: '2023-01-04T00:00:00', total: '150', total_tax: '15' }, // Wednesday
			] as OrderPayload[];

			const dateRange: DateRange = {
				start: new Date('2023-01-02T00:00:00'),
				end: new Date('2023-01-04T00:00:00'),
			};

			const result = aggregateData(orders, dateRange, undefined, zone);

			expect(result).toHaveLength(3);
			expect(result[0]).toMatchObject({
				key: new Date('2023-01-02T00:00:00').getTime(),
				label: 'Mon 2 Jan',
				total: 100,
			});
			expect(result[1]).toMatchObject({
				key: new Date('2023-01-03T00:00:00').getTime(),
				label: 'Tue 3 Jan',
				total: 200,
			});
			expect(result[2]).toMatchObject({
				key: new Date('2023-01-04T00:00:00').getTime(),
				label: 'Wed 4 Jan',
				total: 150,
			});
		});

		it('should fill in missing days with zeros', () => {
			const orders = [
				{ date_created_gmt: '2023-01-01T00:00:00', total: '100', total_tax: '10' },
				{ date_created_gmt: '2023-01-03T00:00:00', total: '120', total_tax: '12' },
			] as OrderPayload[];

			const dateRange: DateRange = {
				start: new Date('2023-01-01T00:00:00'),
				end: new Date('2023-01-03T00:00:00'),
			};

			const result = aggregateData(orders, dateRange, undefined, zone);

			expect(result).toHaveLength(3);
			expect(result[0]).toMatchObject({
				key: new Date('2023-01-01T00:00:00').getTime(),
				total: 100,
				order_count: 1,
			});
			expect(result[1]).toMatchObject({
				key: new Date('2023-01-02T00:00:00').getTime(),
				total: 0,
				order_count: 0,
			});
			expect(result[2]).toMatchObject({
				key: new Date('2023-01-03T00:00:00').getTime(),
				total: 120,
				order_count: 1,
			});
		});

		describe('single-day reports with order-based trimming', () => {
			it('should trim to order bounds and use 30-minute intervals for short spans', () => {
				const orders = [
					{ date_created_gmt: '2023-01-01T10:15:00', total: '100', total_tax: '10' },
					{ date_created_gmt: '2023-01-01T10:45:00', total: '200', total_tax: '20' },
					{ date_created_gmt: '2023-01-01T12:30:00', total: '150', total_tax: '15' },
					{ date_created_gmt: '2023-01-01T13:45:00', total: '120', total_tax: '12' },
				] as OrderPayload[];

				const dateRange: DateRange = {
					start: new Date('2023-01-01T00:00:00'),
					end: new Date('2023-01-01T23:59:59'),
				};

				const result = aggregateData(orders, dateRange, undefined, zone);

				// Orders span 10:15 to 13:45
				// - effectiveStart: 10:00 (start of hour containing first order)
				// - effectiveEnd: 14:00 (1 hour after start of hour containing last order)
				// - Last order at 13:45 falls into 13:30 bucket, so 13:30 is last interval needed
				expect(result.length).toBeLessThanOrEqual(12);
				expect(result[0]).toMatchObject({ label: '10:00' });
				expect(result[result.length - 1]).toMatchObject({ label: '13:30' });
			});

			it('should aggregate orders in 30-minute buckets', () => {
				const orders = [
					{ date_created_gmt: '2023-01-01T10:00:00', total: '100', total_tax: '10' },
					{ date_created_gmt: '2023-01-01T10:20:00', total: '50', total_tax: '5' },
					{ date_created_gmt: '2023-01-01T10:35:00', total: '200', total_tax: '20' },
					{ date_created_gmt: '2023-01-01T11:00:00', total: '120', total_tax: '12' },
				] as OrderPayload[];

				const dateRange: DateRange = {
					start: new Date('2023-01-01T00:00:00'),
					end: new Date('2023-01-01T23:59:59'),
				};

				const result = aggregateData(orders, dateRange, undefined, zone);

				// Find the 10:00 bucket (should have orders at 10:00 and 10:20)
				const bucket1000 = result.find((d) => d.label === '10:00');
				expect(bucket1000).toMatchObject({ total: 150, order_count: 2 });

				// Find the 10:30 bucket (should have order at 10:35)
				const bucket1030 = result.find((d) => d.label === '10:30');
				expect(bucket1030).toMatchObject({ total: 200, order_count: 1 });

				// Find the 11:00 bucket
				const bucket1100 = result.find((d) => d.label === '11:00');
				expect(bucket1100).toMatchObject({ total: 120, order_count: 1 });
			});

			it('should use larger intervals for longer spans (e.g., 8am-6pm)', () => {
				const orders = [
					{ date_created_gmt: '2023-01-01T08:00:00', total: '100', total_tax: '10' },
					{ date_created_gmt: '2023-01-01T18:00:00', total: '200', total_tax: '20' },
				] as OrderPayload[];

				const dateRange: DateRange = {
					start: new Date('2023-01-01T00:00:00'),
					end: new Date('2023-01-01T23:59:59'),
				};

				const result = aggregateData(orders, dateRange, undefined, zone);

				// 8:00 to 19:00 = 11 hours = 660 minutes
				// 660 / 12 = 55 -> rounds up to 60 minute intervals
				// At 60 min: 08:00, 09:00, ..., 19:00 = 12 intervals
				expect(result.length).toBeLessThanOrEqual(12);

				// Check that intervals are 60 minutes apart
				const firstLabel = result[0].label;
				const secondLabel = result[1]?.label;
				expect(firstLabel).toBe('08:00');
				expect(secondLabel).toBe('09:00');
			});

			it('should show full day with 2-hour intervals when no orders', () => {
				const orders = [] as OrderPayload[];

				const dateRange: DateRange = {
					start: new Date('2023-01-01T00:00:00'),
					end: new Date('2023-01-01T23:59:59'),
				};

				const result = aggregateData(orders, dateRange, undefined, zone);

				// Full day = 24 hours = 1440 minutes
				// 1440 / 12 = 120 -> 2 hour intervals
				// At 120 min: 00:00, 02:00, 04:00, ..., 22:00 = 12 intervals
				expect(result.length).toBe(12);
				expect(result[0]).toMatchObject({ label: '00:00', total: 0, order_count: 0 });
				expect(result[1]).toMatchObject({ label: '02:00' });
			});
		});

		it('should handle empty orders array with multi-day range', () => {
			const orders = [] as OrderPayload[];

			const dateRange: DateRange = {
				start: new Date('2023-01-01T00:00:00'),
				end: new Date('2023-01-03T00:00:00'),
			};

			const result = aggregateData(orders, dateRange, undefined, zone);

			// Should still return the date range filled with zeros
			expect(result).toHaveLength(3);
			expect(result.every((d) => d.total === 0 && d.order_count === 0)).toBe(true);
		});

		it('should ignore orders outside the date range', () => {
			const orders = [
				{ date_created_gmt: '2022-12-31T00:00:00', total: '100', total_tax: '10' }, // Before range
				{ date_created_gmt: '2023-01-02T00:00:00', total: '200', total_tax: '20' }, // In range
				{ date_created_gmt: '2023-01-04T00:00:00', total: '150', total_tax: '15' }, // After range
			] as OrderPayload[];

			const dateRange: DateRange = {
				start: new Date('2023-01-01T00:00:00'),
				end: new Date('2023-01-03T00:00:00'),
			};

			const result = aggregateData(orders, dateRange, undefined, zone);

			expect(result).toHaveLength(3);
			expect(result[0]).toMatchObject({
				key: new Date('2023-01-01T00:00:00').getTime(),
				total: 0,
				order_count: 0,
			});
			expect(result[1]).toMatchObject({
				key: new Date('2023-01-02T00:00:00').getTime(),
				total: 200,
				order_count: 1,
			});
			expect(result[2]).toMatchObject({
				key: new Date('2023-01-03T00:00:00').getTime(),
				total: 0,
				order_count: 0,
			});
		});

		describe('timezone handling consistency', () => {
			/**
			 * These tests verify that order dates are consistently converted via
			 * convertUTCStringToLocalDate before aggregation.
			 *
			 * Key invariant: both dateRange and order dates use the same conversion
			 * function, so they're always in the same timezone (local time).
			 */

			it('should find orders when date range and orders use same conversion', () => {
				// In production, both come from UTC strings converted via convertUTCStringToLocalDate
				// The mock ensures consistency - if either path was different, orders would be missed
				const orders = [
					{ date_created_gmt: '2023-01-01T10:30:00', total: '100', total_tax: '10' },
				] as OrderPayload[];

				const dateRange: DateRange = {
					start: new Date('2023-01-01T00:00:00'),
					end: new Date('2023-01-01T23:59:59'),
				};

				const result = aggregateData(orders, dateRange, undefined, zone);

				// Order should be found and aggregated correctly
				const orderBucket = result.find((d) => d.order_count > 0);
				expect(orderBucket).toBeDefined();
				expect(orderBucket?.total).toBe(100);
			});

			it('should bucket multi-day orders by their date', () => {
				const orders = [
					{ date_created_gmt: '2023-01-01T10:15:00', total: '100', total_tax: '10' },
					{ date_created_gmt: '2023-01-02T14:30:00', total: '200', total_tax: '20' },
				] as OrderPayload[];

				const dateRange: DateRange = {
					start: new Date('2023-01-01T00:00:00'),
					end: new Date('2023-01-03T00:00:00'),
				};

				const result = aggregateData(orders, dateRange, undefined, zone);

				// Multi-day uses daily buckets
				const day1 = result.find((d) => d.key === new Date('2023-01-01T00:00:00').getTime());
				const day2 = result.find((d) => d.key === new Date('2023-01-02T00:00:00').getTime());

				expect(day1).toMatchObject({ total: 100, order_count: 1 });
				expect(day2).toMatchObject({ total: 200, order_count: 1 });
			});

			it('should use isSameDay for single-day detection (calendar day comparison)', () => {
				// A range within the same calendar day should use minute-based intervals
				const orders = [
					{ date_created_gmt: '2023-01-01T14:00:00', total: '100', total_tax: '10' },
				] as OrderPayload[];

				const dateRange: DateRange = {
					start: new Date('2023-01-01T00:00:00'),
					end: new Date('2023-01-01T23:59:59'),
				};

				const result = aggregateData(orders, dateRange, undefined, zone);

				// Single-day reports use time-based labels like "14:00", not date labels like "Sun 1"
				expect(result[0].label).toMatch(/^\d{2}:\d{2}$/);
			});
		});
	});
});

describe('store-zone chart ranges', () => {
	const london = 'Europe/London';
	const start = new Date('2026-09-16T23:00:00Z');
	const end = new Date('2026-09-19T22:59:59.999Z');

	it('generates London midnights and retains late-UTC sales in the store day bucket', () => {
		const dates = generateAllDates(start, end, 'days', undefined, london);
		expect(dates.map((date) => new Date(date).toISOString())).toEqual([
			'2026-09-16T23:00:00.000Z',
			'2026-09-17T23:00:00.000Z',
			'2026-09-18T23:00:00.000Z',
		]);
		const orders = [{ date_created_gmt: '2026-09-16T23:30:00Z', total: '10' }] as OrderPayload[];
		const data = aggregateData(orders, { start, end }, undefined, london);
		expect(data.find((bucket) => bucket.key === start.getTime())).toMatchObject({
			order_count: 1,
			total: 10,
		});
	});

	it('uses the whole London day for an empty single-day chart', () => {
		const range = getEffectiveDailyRange({ start, end: start }, [], london);
		expect(new Date(range.start).toISOString()).toBe('2026-09-16T23:00:00.000Z');
		expect(new Date(range.end).toISOString()).toBe('2026-09-17T22:59:59.999Z');
	});
});

describe('sales count on the day the money moved', () => {
	const dateRange: DateRange = {
		start: new Date('2026-10-18T00:00:00'),
		end: new Date('2026-10-18T23:59:59.999'),
	};
	it('charts a cart started yesterday and paid today under today', () => {
		const orders = [
			{
				date_created_gmt: '2026-10-17T22:15:00',
				date_paid_gmt: '2026-10-18T09:40:00',
				total: '579',
			},
			{ date_created_gmt: '2026-10-18T11:05:00', total: '20' },
		] as OrderPayload[];
		const data = aggregateData(orders, dateRange, undefined, zone);
		expect(data.reduce((sum, b) => sum + b.total, 0)).toBe(599);
		expect(data.find((b) => b.total === 579)).toMatchObject({ order_count: 1 });
		expect(data.find((b) => b.total === 579)?.label).toMatch(/^09:/);
	});
	it('leaves an unpaid cart on its creation day', () => {
		const orders = [{ date_created_gmt: '2026-10-17T22:15:00', total: '579' }] as OrderPayload[];
		expect(
			aggregateData(orders, dateRange, undefined, zone).reduce((sum, b) => sum + b.total, 0)
		).toBe(0);
	});
});

describe('instant buckets and comparison alignment', () => {
	const london = 'Europe/London';
	const range = (start: string, end: string): DateRange => ({
		start: new Date(start),
		end: new Date(end),
	});
	const order = (date: string, total = '10') => ({ date_created_gmt: date, total }) as OrderPayload;
	it('keeps a rounded sale in its 120-minute spring-forward bucket (London 2026-03-29)', () => {
		const r = range('2026-03-29T00:00:00Z', '2026-03-29T22:59:59.999Z');
		const data = aggregateData(
			[
				order('2026-03-29T00:10:00Z'),
				order('2026-03-29T03:30:00Z', '25'),
				order('2026-03-29T22:15:00Z'),
			],
			r,
			undefined,
			london
		);
		expect(data.find((b) => b.key === Date.parse('2026-03-29T02:00:00Z'))).toMatchObject({
			label: '03:00',
			total: 25,
			order_count: 1,
		});
		expect(data.reduce((sum, b) => sum + b.total, 0)).toBe(45);
	});
	it('keeps the repeated fall-back hour as distinct instant buckets (London 2026-10-25)', () => {
		const r = range('2026-10-24T23:00:00Z', '2026-10-25T23:59:59.999Z');
		const data = aggregateData(
			[order('2026-10-25T00:10:00Z'), order('2026-10-25T01:10:00Z', '20')],
			r,
			undefined,
			london
		);
		const repeated = data.filter((b) => b.label === '01:00');
		expect(repeated.map((b) => b.key)).toEqual([
			Date.parse('2026-10-25T00:00:00Z'),
			Date.parse('2026-10-25T01:00:00Z'),
		]);
		expect(repeated.map((b) => b.total)).toEqual([10, 20]);
	});
	it('aligns Tuesday 09:00 with last Monday 09:00 and trims on their union', () => {
		const r = range('2026-09-21T23:00:00Z', '2026-09-22T22:59:59.999Z');
		const c = range('2026-09-13T23:00:00Z', '2026-09-14T22:59:59.999Z');
		const orders = [order('2026-09-22T11:00:00Z')];
		const previous = [order('2026-09-14T08:00:00Z', '42')];
		const buckets = aggregateData(orders, r, undefined, london, { orders: previous, range: c });
		const compared = aggregateComparison(previous, c, buckets, r, 'day', london);
		expect(buckets[0].label).toBe('09:00');
		expect(compared).toHaveLength(buckets.length);
		expect(compared[0].total).toBe(42);
	});
	it('aligns the fall-back days 25th hour with a null counterpart', () => {
		const r = range('2026-10-24T23:00:00Z', '2026-10-25T23:59:59.999Z');
		const c = range('2026-10-23T23:00:00Z', '2026-10-24T22:59:59.999Z');
		const buckets = aggregateData([order('2026-10-25T23:10:00Z')], r, undefined, london);
		const compared = aggregateComparison([], c, buckets, r, 'day', london);
		expect(compared).toHaveLength(buckets.length);
		expect(compared.every((b) => b.total === null)).toBe(true);
	});
	it('aligns March by day-of-month and gives March 31st no February counterpart', () => {
		const r = range('2026-03-01T00:00:00Z', '2026-03-31T22:59:59.999Z');
		const c = range('2026-02-01T00:00:00Z', '2026-02-28T23:59:59.999Z');
		const buckets = aggregateData([], r, undefined, london);
		const compared = aggregateComparison(
			[order('2026-02-01T12:00:00Z', '31')],
			c,
			buckets,
			r,
			'month',
			london
		);
		expect(buckets).toHaveLength(31);
		expect(compared[0].total).toBe(31);
		expect(compared[27].total).toBe(0);
		expect(compared.slice(28).map((b) => b.total)).toEqual([null, null, null]);
	});
	it('aligns a week by the whole midnight offset across DST, not individual weekdays', () => {
		const r = range('2026-03-23T00:00:00Z', '2026-03-29T22:59:59.999Z');
		const c = range('2026-03-16T00:00:00Z', '2026-03-22T23:59:59.999Z');
		const buckets = aggregateData([], r, undefined, london);
		const compared = aggregateComparison(
			[order('2026-03-22T22:30:00Z', '17'), order('2026-03-22T23:30:00Z', '99')],
			c,
			buckets,
			r,
			'week',
			london
		);
		expect(compared).toHaveLength(7);
		expect(compared[6].total).toBe(17);
	});
	it('leaves an unplotted previous-month 31st out of the series without mutating its orders', () => {
		const r = range('2026-04-01T00:00:00Z', '2026-04-30T23:59:59.999Z');
		const c = range('2026-03-01T00:00:00Z', '2026-03-31T23:59:59.999Z');
		const previous = [order('2026-03-30T12:00:00Z', '20'), order('2026-03-31T12:00:00Z', '80')];
		const compared = aggregateComparison(
			previous,
			c,
			aggregateData([], r, undefined, 'UTC'),
			r,
			'month',
			'UTC'
		);
		expect(compared.reduce((sum, b) => sum + (b.total ?? 0), 0)).toBe(20);
		expect(previous.reduce((sum, o) => sum + Number(o.total), 0)).toBe(100);
	});
});

// Exercise the existing provider cutoff and the new aggregator together, not a second cutoff implementation.
it('a live day drops comparison orders after now while preserving the whole comparison series', () => {
	jest.useFakeTimers().setSystemTime(new Date('2026-09-22T10:00:00Z'));
	const { fakeQueryHandle } = jest.requireActual('@wcpos/core-test/fake-query-handle');
	const comparisonHandle = fakeQueryHandle({
		result: {
			hits: [
				{
					record: {
						uuid: 'morning',
						payload: { status: 'completed', date_created_gmt: '2026-09-21T08:00:00Z', total: '10' },
					},
				},
				{
					record: {
						uuid: 'afternoon',
						payload: { status: 'completed', date_created_gmt: '2026-09-21T14:00:00Z', total: '40' },
					},
				},
			],
		},
	});
	function Probe() {
		const data = useReportsData();
		const buckets = aggregateData([], data.dateRange, undefined, 'Europe/London');
		const cut = aggregateComparison(
			data.comparisonOrders,
			data.comparisonRange,
			buckets,
			data.dateRange,
			'day',
			'Europe/London'
		);
		const whole = aggregateComparison(
			data.wholeComparisonOrders,
			data.comparisonRange,
			buckets,
			data.dateRange,
			'day',
			'Europe/London'
		);
		return React.createElement(
			'span',
			null,
			`${cut.reduce((sum, b) => sum + (b.total ?? 0), 0)}/${whole.reduce((sum, b) => sum + (b.total ?? 0), 0)}`
		);
	}
	const Provider = ReportsProvider as React.ComponentType<
		React.PropsWithChildren<Omit<React.ComponentProps<typeof ReportsProvider>, 'children'>>
	>;
	const QueryProvider = QueryStateProvider as React.ComponentType<
		React.PropsWithChildren<Omit<React.ComponentProps<typeof QueryStateProvider>, 'children'>>
	>;
	try {
		const result = renderToStaticMarkup(
			React.createElement(
				QueryProvider,
				{
					collection: 'orders',
					initialPageSize: Number.MAX_SAFE_INTEGER,
					initialSort: { field: 'date_created_gmt', direction: 'desc' },
					initialFilters: {
						store: '9',
						dateRange: { from: '2026-09-21T23:00:00Z', to: '2026-09-22T22:59:59.999Z' },
					},
				},
				React.createElement(
					ReportsScopeProvider,
					null,
					React.createElement(
						Provider,
						{
							handle: fakeQueryHandle(),
							comparisonHandle,
							refundsHandle: fakeQueryHandle(),
						},
						React.createElement(ReportsComparison, null, React.createElement(Probe))
					)
				)
			)
		);
		expect(result).toBe('<span>10/50</span>');
	} finally {
		jest.useRealTimers();
	}
});

describe('corrected sale days', () => {
	const range = (day: string): DateRange => ({
		start: new Date(`2026-11-${day}T00:00:00Z`),
		end: new Date(`2026-11-${day}T23:59:59.999Z`),
	});
	const corrected = {
		date_created_gmt: '2026-11-24T10:00:00',
		date_paid_gmt: '2026-11-24T10:00:00',
		total: '42',
		meta_data: [
			{
				key: '_wcpos_sale_day',
				value: JSON.stringify({ at_gmt: '2026-11-23T09:12:00Z', reason: 'Late entry' }),
			},
		],
	} as OrderPayload;
	it('charts under the corrected day, not the paid day', () => {
		const buckets = aggregateData([corrected], range('23'), undefined, 'UTC');
		expect(buckets.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(42);
		expect(buckets.find((bucket) => bucket.total === 42)?.label).toBe('09:00');
		expect(
			aggregateData([corrected], range('24'), undefined, 'UTC').reduce(
				(sum, bucket) => sum + bucket.total,
				0
			)
		).toBe(0);
	});
	it('shifts a corrected comparison sale when trimming the current chart', () => {
		const original = structuredClone(corrected);
		const buckets = aggregateData(
			// Explicit Z: the mocked converter reads a bare string as device-local, production as UTC.
			[{ date_paid_gmt: '2026-11-24T12:00:00Z', total: '10' }] as OrderPayload[],
			range('24'),
			undefined,
			'UTC',
			{ orders: [corrected], range: range('23') }
		);
		expect(buckets[0].label).toBe('09:00');
		const compared = aggregateComparison(
			[corrected],
			range('23'),
			buckets,
			range('24'),
			'day',
			'UTC'
		);
		expect(compared[0].total).toBe(42);
		expect(corrected).toEqual(original);
	});
});
