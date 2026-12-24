import * as React from 'react';

import type { CustomerPayload, EngineRecord, ReadonlyEngineRecord } from '@wcpos/query';

import { useLocalMutation } from '../../hooks/mutations/use-local-mutation';
import { useMutation } from '../../hooks/mutations/use-mutation';
import { useWithholdContactBlanks } from '../../hooks/use-withheld-contact-details';

export function useCustomerRecord() {
	const { create } = useMutation({ collectionName: 'customers', showSuccessToast: false });
	const { localPatch } = useLocalMutation();
	const withhold = useWithholdContactBlanks();
	const createCustomer = React.useCallback(
		(data: Record<string, unknown>): Promise<ReadonlyEngineRecord<'customers'> | undefined> =>
			create({ data: withhold(data) }).catch(() => undefined) as Promise<
				EngineRecord<'customers'> | undefined
			>,
		[create, withhold]
	);
	const saveCustomerFields = React.useCallback(
		async (
			customer: ReadonlyEngineRecord<'customers'>,
			data: Partial<CustomerPayload>
		): Promise<boolean> =>
			!!(await localPatch({ document: customer, data: withhold(data) }))?.document,
		[localPatch, withhold]
	);
	return { createCustomer, saveCustomerFields };
}
