export const DISPLAY_KEY_HEADER = 'X-WCPOS-Display-Key';
// 43 base64url characters: the syntax the store checks (contract 2); entropy comes from the CSPRNG.
export const DISPLAY_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DISPLAY_KEY_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** Maps 43 CSPRNG bytes to 43 base64url characters (6 uniform bits each, 258 bits in all). */
export function makeDisplayKey(bytes: Uint8Array): string {
	if (bytes.length !== 43) throw new Error('Customer display key needs 43 random bytes');
	return Array.from(bytes, (b) => DISPLAY_KEY_ALPHABET[b & 63]).join('');
}

export type HttpRequest = {
	method: 'GET' | 'POST' | 'DELETE';
	url: string;
	data?: unknown;
	params?: Record<string, unknown>;
	headers?: Record<string, string>;
};
export type HttpFunction = <T = unknown>(request: HttpRequest) => Promise<{ data: T }>;
export interface DisplayRegistryRow {
	id: string;
	name: string;
	device_id: string;
	store_id: number;
	paired_at: number; // unix seconds
	last_seen: number; // unix seconds
	connected: boolean;
}
export interface PairingCode {
	code: string;
	expires_at: number; // unix seconds
}
export type SignalType = 'offer' | 'answer' | 'candidate' | 'bye' | 'snapshot';
export interface OutgoingSignal {
	from: string;
	to: 'display';
	type: SignalType;
	session: string;
	body: unknown;
}
export interface IncomingSignal extends Omit<OutgoingSignal, 'from' | 'to' | 'type'> {
	id: number;
	from: 'display';
	to: string;
	// A booting display posts `ready`; a server that predates it refuses the post, so none arrives.
	type: SignalType | 'ready';
	created_at: string;
}
export function createSignalingClient(restRoot: string, http: HttpFunction, posKey: string | null) {
	if (posKey !== null && !DISPLAY_KEY_PATTERN.test(posKey))
		throw new Error('Customer display key is not valid');
	const auth = posKey === null ? {} : { headers: { [DISPLAY_KEY_HEADER]: posKey } };
	const root = restRoot.replace(/\/$/, '');
	return {
		async mintPairingCode(deviceId: string, storeId: number): Promise<PairingCode> {
			return (
				await http<PairingCode>({
					...auth,
					method: 'POST',
					url: `${root}/pairings`,
					data: { device_id: deviceId, store_id: storeId },
				})
			).data;
		},
		async listDisplays(deviceId: string): Promise<DisplayRegistryRow[]> {
			return (
				await http<DisplayRegistryRow[]>({
					...auth,
					method: 'GET',
					url: `${root}/displays`,
					params: { device_id: deviceId },
				})
			).data;
		},
		async readSignals(displayId: string, since: number): Promise<IncomingSignal[]> {
			return (
				await http<{ messages: IncomingSignal[] }>({
					...auth,
					method: 'GET',
					url: `${root}/displays/${displayId}/signal`,
					params: { for: 'pos', since },
				})
			).data.messages;
		},
		// Resolves to the mailbox id the server gave the signal, or null when the body carries none.
		async postSignal(displayId: string, signal: OutgoingSignal): Promise<number | null> {
			const { data } = await http<{ id?: unknown } | null>({
				...auth,
				method: 'POST',
				url: `${root}/displays/${displayId}/signal`,
				data: signal,
			});
			return typeof data?.id === 'number' ? data.id : null;
		},
		async forget(displayId: string, deviceId: string): Promise<void> {
			await http({
				...auth,
				method: 'DELETE',
				url: `${root}/displays/${displayId}`,
				params: { device_id: deviceId },
			});
		},
	};
}
export type SignalingClient = ReturnType<typeof createSignalingClient>;
