import { permissionRegistrySupported } from './permission-registry';

describe('permissionRegistrySupported', () => {
	it.each([undefined, '', 'garbage', '1.11.4', '2.0.0', '2.0.8'])(
		'is false for pre-registry or unknown WCPOS version %s',
		(wcposVersion) => {
			expect(permissionRegistrySupported(wcposVersion)).toBe(false);
		}
	);

	it.each(['2.1.0', '2.1.0-beta.1', '2.2.3', '3.0.0'])(
		'is true for WCPOS version %s',
		(wcposVersion) => {
			expect(permissionRegistrySupported(wcposVersion)).toBe(true);
		}
	);
});
