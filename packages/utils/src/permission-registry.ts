/**
 * The first plugin line with `Permission_Registry` (cashier-permissions spec). A version check,
 * because a 2.0.x plugin sends no registry marker to detect.
 */
export const PERMISSION_REGISTRY_MIN_VERSION = '2.1.0';

/** Whether the connected plugin grants the registry capabilities; unknown or older is false. */
export function permissionRegistrySupported(wcposVersion: string | null | undefined): boolean {
	const [, major, minor] = wcposVersion?.match(/^(\d+)\.(\d+)/) ?? [];
	const [minMajor, minMinor] = PERMISSION_REGISTRY_MIN_VERSION.split('.').map(Number);
	return (
		major !== undefined &&
		minor !== undefined &&
		(Number(major) > minMajor || (Number(major) === minMajor && Number(minor) >= minMinor))
	);
}
