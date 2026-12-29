import * as React from 'react';

import { EmptyState } from '@wcpos/components/empty-state';
import { retryableLazy } from '@wcpos/components/lib/retryable-lazy';
// Use the alias so route tests can mock the same module name.
import { loadRest } from '@wcpos/core/screens/main/rest/lazy';

import { useT } from '../../../contexts/translations';

type Rest = Awaited<ReturnType<typeof loadRest>>;

// Offline before the screens' chunk ever downloaded (see ./warmup-bridge.tsx).
function NeedsConnection() {
	const t = useT();
	return React.createElement(EmptyState, {
		kind: 'empty',
		title: t('common.screen_needs_connection'),
		testID: 'screen-needs-connection',
	});
}

// See retryableLazy for rejected chunk handling.
export function lazyRest<P extends object>(
	pick: (rest: Rest) => React.ComponentType<P>
): React.ComponentType<P> {
	return retryableLazy(() => loadRest().then((rest) => ({ default: pick(rest) })), NeedsConnection);
}
