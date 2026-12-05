import { useDocField } from '@wcpos/query';
import { permissionRegistrySupported } from '@wcpos/utils/permission-registry';

import { useAppState } from '../../../contexts/app-state';
import { deriveUserCapabilities } from './user-capabilities';

export function useUserCapabilities() {
	const { site, wpCredentials } = useAppState();
	const capabilities = useDocField(wpCredentials, (credentials) => credentials.capabilities);
	const wcposVersion = useDocField(site, (value) => value.wcpos_version);

	return deriveUserCapabilities(capabilities, {
		registry: permissionRegistrySupported(wcposVersion),
	});
}
