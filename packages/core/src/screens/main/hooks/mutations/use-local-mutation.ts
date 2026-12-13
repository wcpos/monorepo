import * as React from 'react';

import { useQueryRuntime, type WriteableCollection } from '@wcpos/query';
import {
	ActiveScopeChangedTwiceError,
	applyLocalPatch,
	documentRecordId,
	type LocalPatchProps,
	ResidentWriteError,
	type WriteTarget,
} from '@wcpos/query/mutations';
import { getErrorMessage, getLogger, markErrorReported } from '@wcpos/utils/logger';
import { ERROR_CODES, type ErrorCode } from '@wcpos/utils/logger/generated/error-codes.generated';

import { useBoundRegisterReader } from '../../../../services/register/use-register-binding';

export {
	documentRecordId,
	findEngineResident,
	insertEngineResident,
	patchEngineResident,
	patchAndEnqueueEngineResident,
	syncableChanges,
	writeableCollection,
	type RecordWriteTarget,
	type WriteTarget,
	type PayloadChanges,
} from '@wcpos/query/mutations';
const mutationLogger = getLogger(['wcpos', 'mutations', 'local']);
export const useLocalMutation = () => {
	const manager = useQueryRuntime();
	const readRegisterId = useBoundRegisterReader();
	const localPatch = React.useCallback(
		async <TDocument extends WriteTarget, TData extends object>(
			input: LocalPatchProps<TDocument, TData>,
			/**
			 * `explicit`: the cashier asked for this push, so an open cart's hold never holds it.
			 * `collectionName`: names the collection for an identity-only target (commands only).
			 * `stampTill: false`: a management write never adds this device's register or till rows.
			 */
			options: {
				explicit?: boolean;
				collectionName?: WriteableCollection;
				stampTill?: boolean;
			} = {}
		) => {
			const { document } = input;
			try {
				return await applyLocalPatch(manager, input, {
					registerId: readRegisterId() ?? undefined,
					...(options.explicit ? { explicit: true } : {}),
					...(options.collectionName ? { collectionName: options.collectionName } : {}),
					...(options.stampTill === false ? { stampTill: false } : {}),
				});
			} catch (failure) {
				const error = failure instanceof ResidentWriteError ? failure.cause : failure;
				if ((error as { code?: string })?.code === 'write-superseded-by-delete') throw error;
				const err = error as Record<string, unknown>;
				let message = getErrorMessage(error);
				let errorCode: ErrorCode = ERROR_CODES.LOCAL_DB_WRITE_FAILED;
				if (err.rxdb) {
					message = 'rxdb ' + String(err.code);
					errorCode = ERROR_CODES.LOCAL_DB_WRITE_FAILED;
				}
				// No explicit title: SYNC101's own summary and hint say what happened and
				// what to do. "There was an error: rxdb CONFLICT" said neither; the raw
				// message stays in the row's context.
				mutationLogger.error('Local mutation failed', {
					code: errorCode,
					showToast: true,
					context: {
						documentId:
							failure instanceof ResidentWriteError
								? failure.documentId
								: documentRecordId(document),
						collectionName:
							failure instanceof ResidentWriteError ? failure.collectionName : undefined,
						error: message,
					},
				});
				if (error instanceof ActiveScopeChangedTwiceError) {
					// Reported above; callers that catch the rethrow must not report it again.
					markErrorReported(error);
					throw error;
				}
			}
		},
		[manager, readRegisterId]
	);
	return { localPatch };
};
