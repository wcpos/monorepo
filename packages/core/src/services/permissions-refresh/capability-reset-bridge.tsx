import * as React from 'react';

import { Toast } from '@wcpos/components/toast';
import {
	createContactClearer,
	resetCashierCollections,
	scopeHoldsField,
	useDocField,
	useQueryRuntime,
} from '@wcpos/query';
import { hasWithheldData, markWithheldData, unmarkWithheldData } from '@wcpos/query/store-local';
import { useCapabilitiesConfirmed } from '@wcpos/query/user-db';
import { getLogger } from '@wcpos/utils/logger';
import { permissionRegistrySupported } from '@wcpos/utils/permission-registry';

import { useStoreSession } from '../../contexts/app-state';
import {
	CAPABILITY_RESETS,
	heldResetCapabilities,
} from '../../contexts/permissions/capability-resets';
import { useT } from '../../contexts/translations';
import { createCapabilityResetTrigger } from './capability-reset-trigger';

const logger = getLogger(['wcpos', 'permissions', 'capabilityReset']);

/** Re-pulls the collections a capability change invalidates, for the signed-in cashier only. */
export function CapabilityResetBridge({
	storeId,
	cashierId,
}: {
	storeId: string | number;
	cashierId: string | number;
}): null {
	const { site, wpCredentials, storeDB } = useStoreSession();
	const runtime = useQueryRuntime();
	const t = useT();
	const capabilities = useDocField(wpCredentials, (credentials) => credentials.capabilities);
	const wcposVersion = useDocField(site, (value) => value.wcpos_version);
	const registry = permissionRegistrySupported(wcposVersion);
	const confirmed = useCapabilitiesConfirmed(wpCredentials, registry);
	const trigger = React.useRef<ReturnType<typeof createCapabilityResetTrigger> | null>(null);
	const snapshot = React.useRef<[ReturnType<typeof heldResetCapabilities>, boolean]>([
		undefined,
		false,
	]);
	// Read when a run starts, so a locale change does not rebuild the trigger and lose its baseline.
	const translate = React.useRef({ t });

	React.useEffect(() => {
		translate.current = { t };
	}, [t]);

	// Declared before the trigger's effect, so on mount the snapshot is stored before it is created.
	React.useEffect(() => {
		// The same map the trigger diffs, passed explicitly.
		snapshot.current = [
			heldResetCapabilities(capabilities, { registry }, CAPABILITY_RESETS),
			confirmed,
		];
		trigger.current?.observe(...snapshot.current);
	}, [capabilities, registry, confirmed]);

	React.useEffect(() => {
		// With no rows there is nothing to watch: no trigger, no scan, no reset.
		if (Object.keys(CAPABILITY_RESETS).length === 0) return;
		// The layout keys this bridge per scope; a run still checks the engine's active scope, since
		// the engine switches scope before the layout remounts.
		const activeScopeId = async () => {
			const active = await runtime.engine.whenActive();
			if (
				String(active.identity.cashierId) !== String(cashierId) ||
				String(active.identity.storeId) !== String(storeId)
			)
				throw new Error('capability reset: active scope is not the signed-in cashier');
			return active.scopeId;
		};
		let clearer: ReturnType<typeof createContactClearer> | undefined;
		const created = createCapabilityResetTrigger({
			resets: CAPABILITY_RESETS,
			reset: async (plan) => {
				const scopeId = await activeScopeId();
				// After the scope check, so a refused run never tells the cashier their data is refreshing.
				Toast.show({ type: 'info', title: translate.current.t('permissions.data_refreshing') });
				await resetCashierCollections(runtime.engine, plan.targets, {
					scopeId,
					withheld: plan.withheld,
				});
			},
			holds: async (collection, field) =>
				scopeHoldsField(runtime.engine, collection, field, await activeScopeId()),
			marks: {
				mark: async (key) => {
					const scopeId = await activeScopeId();
					await markWithheldData(storeDB, scopeId, key);
					clearer ??= createContactClearer({ engine: runtime.engine, storeDB, scopeId, logger });
				},
				unmark: async (key) => {
					await unmarkWithheldData(storeDB, await activeScopeId(), key);
					clearer = undefined;
				},
				has: async (key) => hasWithheldData(storeDB, await activeScopeId(), key),
			},
			contacts: {
				remember: async () => clearer?.remember(),
				start: async () => clearer?.start(),
				stop: async () => clearer?.stop(),
			},
			logger,
		});
		trigger.current = created;
		created.observe(...snapshot.current);
		return () => {
			created.dispose();
			if (trigger.current === created) trigger.current = null;
		};
	}, [runtime.engine, storeId, cashierId, storeDB]);

	return null;
}
