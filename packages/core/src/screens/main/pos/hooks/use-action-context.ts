import * as React from 'react';

import { readStockPayload, useDocField, useQueryRuntime } from '@wcpos/query';
import { getLogger } from '@wcpos/utils/logger';
import {
	findOpenSession,
	isRegisterCounting,
	readBoundRegister,
	readCurrentSession,
} from '@wcpos/query/register-session';

import { usePaymentMethods } from '../../hooks/use-payment-methods';
import { useStoreSession } from '../../../../contexts/app-state';
import { useT } from '../../../../contexts/translations';
import {
	type ActionActor,
	type ActionContext,
	createActionContext,
} from '../../../../extensions/actions';
import { useRegister } from '../../../../services/register/use-register';

const ACTIONS_CATEGORY = ['wcpos', 'pos', 'actions'];

/** The cashier as an audit row names them (the shape `checkout.complete`'s payload carries). */
export type Cashier = { id: string; name: string };

export function useActionContext(): {
	ctx: ActionContext;
	actor: ActionActor;
	cashier: Cashier | null;
	/** Whether the bound register's session is being counted; an event-time read, never a subscription. */
	readCounting: () => Promise<boolean>;
	/** Why an add is refused, sessions on: `'unbound'` (no register on this device) or `'closed'` (the products column's "Price check only"); `false` lets it through. An event-time read, never a subscription. */
	readPriceCheck: () => Promise<false | 'closed' | 'unbound'>;
	/** The signed-in user's WordPress capabilities as last synced; `undefined` when not known. */
	readCapabilities: () => readonly string[] | undefined;
} {
	const runtime = useQueryRuntime();
	const t = useT();
	const { store, wpCredentials, userDB, storeDB, site } = useStoreSession();
	const sessionsOn = !!useDocField(store, (value) => value.register_sessions);
	const preventOverselling = useDocField(store, (value) => value.prevent_overselling) === true;
	const priceDecimals = useDocField(store, (value) => value.price_num_decimals) ?? 2;
	const userId = wpCredentials.id ?? null;
	const capabilities = useDocField(wpCredentials, (value) => value.capabilities);
	const registerId = useRegister()?.id ?? null;
	const { byId: paymentMethods } = usePaymentMethods();
	return React.useMemo(
		() => ({
			ctx: createActionContext({
				// The logger's `error` wants a code the contract does not carry; a hook's row is a warn
				// at most, so the widened call is safe and the type is the only thing in the way.
				log: (level, message, options) => {
					const { category, ...rest } = options ?? {};
					(
						getLogger([...(category ?? ACTIONS_CATEGORY)])[level] as (
							message: string,
							options?: unknown
						) => void
					)(message, rest);
				},
				t,
				readCatalog: async (kind, id) =>
					(await readStockPayload(
						runtime.engine,
						kind === 'product' ? 'products' : 'variations',
						id
					)) as Record<string, unknown> | null,
				readPaymentMethod: (id) => paymentMethods.get(id) ?? null,
				preventOverselling,
				priceDecimals,
				// A read, so a guard may call it before `next`: the pre-action write that
				// `requireOpenSession` makes stays with the writer (the tender's bottom handler).
				resolveSession: async () => {
					const registerId = (await readBoundRegister(userDB, site.uuid!, store.id))?.id ?? null;
					const session = await findOpenSession(storeDB, registerId, sessionsOn);
					return { registerId, sessionId: session?.id ?? null };
				},
			}),
			actor: { userId, registerId, sessionId: null }, // Stamped when the checkout slice lands.
			cashier:
				userId == null
					? null
					: {
							id: String(userId),
							name: wpCredentials.display_name || wpCredentials.username || '',
						},
			// Every product tile mounts the add hooks: this runs on the tap or scan, not in render.
			readCounting: async () => {
				if (!sessionsOn) return false;
				const registerId = (await readBoundRegister(userDB, site.uuid!, store.id))?.id;
				if (!registerId) return false;
				return isRegisterCounting(storeDB, registerId);
			},
			readPriceCheck: async () => {
				if (!sessionsOn) return false;
				const registerId = (await readBoundRegister(userDB, site.uuid!, store.id))?.id;
				// No register here: checkout could never complete the sale, so refuse it now.
				if (!registerId) return 'unbound';
				// `undefined` (unreadable) never refuses an add.
				return (await readCurrentSession(storeDB, registerId)) === null ? 'closed' : false;
			},
			readCapabilities: () => capabilities,
		}),
		[
			runtime,
			t,
			paymentMethods,
			preventOverselling,
			priceDecimals,
			userId,
			capabilities,
			wpCredentials.display_name,
			wpCredentials.username,
			registerId,
			userDB,
			site.uuid,
			store.id,
			storeDB,
			sessionsOn,
		]
	);
}
