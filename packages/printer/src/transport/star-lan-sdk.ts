/**
 * A Star printer the Star SDK found on the LAN. Its address is the SDK identifier (a MAC such as
 * `001162425C79`), not a host, so it prints through `StarNativeAdapter` on the Lan interface and is
 * never TCP-probed. One rule for routing (printer-service, device-adapter) and the setup list.
 * A sibling module, not device-adapter.ts: that file has web and Electron twins without it.
 */
export function isStarLanSdkProfile(p: { vendor?: string; nativeInterfaceType?: string }): boolean {
	return p.vendor === 'star' && p.nativeInterfaceType?.toLowerCase() === 'lan';
}
