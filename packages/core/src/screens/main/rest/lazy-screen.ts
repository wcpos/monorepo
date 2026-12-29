import * as React from 'react';

import { EmptyState } from '@wcpos/components/empty-state';
import { retryableLazy } from '@wcpos/components/lib/retryable-lazy';
// Use the alias so route tests can mock the same module name.
import { loadRest } from '@wcpos/core/screens/main/rest/lazy';

import { useT } from '../../../contexts/translations';

type Rest = Awaited<ReturnType<typeof loadRest>>;

// The docs page on what a till can do offline.
const OFFLINE_DOCS_URL = 'https://docs.wcpos.com/getting-started/offline';

// Offline before the screens' chunk ever downloaded (see ./warmup-bridge.tsx).
function NeedsConnection({ retry }: { retry: () => void }) {
	const t = useT();
	return React.createElement(EmptyState, {
		kind: 'failed',
		title: t('common.screen_needs_connection'),
		action: { label: t('common.retry'), onPress: retry, testID: 'screen-needs-connection-retry' },
		docs: { label: t('common.learn_more'), href: OFFLINE_DOCS_URL },
		testID: 'screen-needs-connection',
	});
}

// See retryableLazy for rejected chunk handling.
export function lazyRest<P extends object>(
	pick: (rest: Rest) => React.ComponentType<P>
): React.ComponentType<P> {
	return retryableLazy(() => loadRest().then((rest) => ({ default: pick(rest) })), NeedsConnection);
}
