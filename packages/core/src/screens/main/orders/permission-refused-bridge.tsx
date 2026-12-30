import * as React from 'react';

import { useQueryRuntime } from '@wcpos/query';
import { getLogger } from '@wcpos/utils/logger';
import type { EngineEvent } from '@wcpos/sync-engine';

import { useT } from '../../../contexts/translations';
import { permissionMessage } from '../pos/checkout/permission-message';

const logger = getLogger(['wcpos', 'orders', 'permissions']);

/**
 * The store's `refused[]` on a 200 order or customer push (roadmap#627 B): the store already saved
 * its own values, and the acknowledgement adopts them, so the cashier is owed only one line per
 * entry. One acknowledgement is one push, so each line shows once. Other collections stay silent.
 */
export function PermissionRefusedBridge() {
	const runtime = useQueryRuntime();
	const t = useT();
	React.useEffect(() => {
		const handle = (event: EngineEvent) => {
			if (event.type !== 'write-acknowledged') return;
			if (event.collection !== 'orders' && event.collection !== 'customers') return;
			for (const entry of event.refused ?? []) {
				const line = entry.kept
					? t('permissions.refused_kept')
					: (permissionMessage(t, entry.code) ??
						(entry.message || t('permissions.refused_unnamed')));
				if (line) logger.warn(line, { showToast: true, toast: { type: 'error' } });
			}
		};
		return runtime.engine.events(handle);
	}, [runtime, t]);
	return null;
}
