import * as React from 'react';

import { type ReadonlyEngineRecord, useQueryRuntime } from '@wcpos/query';

import type { FieldValues, UseFormReturn } from 'react-hook-form';

/** The store kept a tax ID another plugin saved, not the one this push sent. */
const TAX_ID_SAVED_ELSEWHERE = 'wcpos_tax_id_saved_elsewhere';

/**
 * After the store refuses a tax ID, the open form shows the ones the store holds. The record adopts
 * the store's document only once its last queued edit is acknowledged, so the form owes them until then.
 */
export function useStoreTaxIds<T extends FieldValues>({
	collection,
	record,
	form,
	flush,
}: {
	collection: 'orders' | 'customers';
	record: ReadonlyEngineRecord<'orders'> | ReadonlyEngineRecord<'customers'>;
	form: UseFormReturn<T>;
	flush: () => Promise<boolean>;
}) {
	const runtime = useQueryRuntime();
	const { uuid } = record;
	const owed = React.useRef(false);
	// A newer revision of the record must not resubscribe: that would drop a reset in progress.
	const latest = React.useRef({ record, form, flush });
	React.useEffect(() => {
		latest.current = { record, form, flush };
	}, [record, form, flush]);

	React.useEffect(() => {
		let active = true;
		owed.current = false;
		const settle = async () => {
			await latest.current.flush();
			if (!active || !owed.current) return;
			const current = latest.current;
			const { payload, local } = current.record.getLatest();
			if (local?.pendingMutationIds?.length) return;
			owed.current = false;
			// The reset cancels a debounced write, so one typed during the wait is started first.
			void current.flush();
			current.form.reset({ ...current.form.getValues(), tax_ids: payload.tax_ids ?? [] } as T);
		};
		const unsubscribe = runtime.engine.events((event) => {
			if (event.type !== 'write-acknowledged') return;
			if (event.collection !== collection || event.recordId !== uuid) return;
			if (event.refused?.some(({ code }) => code === TAX_ID_SAVED_ELSEWHERE)) owed.current = true;
			if (owed.current) void settle();
		});
		return () => {
			active = false;
			unsubscribe();
		};
	}, [runtime, collection, uuid]);
}
