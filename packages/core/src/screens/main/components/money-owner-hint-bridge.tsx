import * as React from 'react';

import { useQueryRuntime } from '@wcpos/query';

import { createMoneyOwnerHintWriter } from '../pos/commands/money-owner-hint-writer';
import { useBoundRegisterReader } from '../../../services/register/use-register-binding';

export function MoneyOwnerHintBridge() {
	const manager = useQueryRuntime();
	const readRegisterId = useBoundRegisterReader();
	// The engine drains on every route; ownership persistence must outlive the POS.
	React.useEffect(
		() => createMoneyOwnerHintWriter(manager, readRegisterId),
		[manager, readRegisterId]
	);
	return null;
}
