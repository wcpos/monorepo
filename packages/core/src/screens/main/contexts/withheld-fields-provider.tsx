import * as React from 'react';

import { useUserCapabilities } from '../hooks/use-user-capabilities';
import { withheldFieldKeys, WithheldFieldsContext } from './withheld-fields';

/** Provides the withheld display keys from the signed-in cashier's capabilities. Kept apart from ./withheld-fields so shared components never load app state. */
export function WithheldFieldsProvider({
	children,
}: {
	children: React.ReactNode;
}): React.JSX.Element {
	const {
		caps: { canViewCosts },
	} = useUserCapabilities();
	const withheld = React.useMemo(() => withheldFieldKeys({ canViewCosts }), [canViewCosts]);
	return (
		<WithheldFieldsContext.Provider value={withheld}>{children}</WithheldFieldsContext.Provider>
	);
}
