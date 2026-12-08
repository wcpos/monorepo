import { log } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';

import { PIN_CODES, PIN_LOCKOUT_FALLBACK_MINUTES, PIN_ROUTE } from './pin-contract';

import type { PinVerifier } from './verify-pin-offline';

export type OnlinePinResult =
	| { kind: 'ok'; verifier: PinVerifier | null }
	| { kind: 'wrong' }
	| { kind: 'locked'; minutes: number }
	| { kind: 'no-pin' }
	/** wcpos_pin_disabled, wcpos_pin_forbidden, wcpos_pin_invalid, any other 4xx */
	| { kind: 'refused' }
	/** no response (network) or 5xx */
	| { kind: 'unreachable' };

type PinHttp = {
	post: (url: string, body: unknown) => Promise<{ data: unknown; status?: number }>;
};

/**
 * What a failed call keeps: status, code and Retry-After, nothing else. The axios error carries
 * the request body, which holds the PIN, so it never leaves this function.
 */
function failureOf(error: unknown) {
	const response = (
		error as {
			response?: { status?: number; data?: { code?: unknown }; headers?: Record<string, unknown> };
		} | null
	)?.response;
	const code = response?.data?.code;
	return {
		status: response?.status,
		code: typeof code === 'string' ? code : undefined,
		retryAfter: response?.headers?.['retry-after'],
	};
}

function lockoutMinutes(retryAfter: unknown): number {
	const seconds = Number(retryAfter);
	if (retryAfter == null || retryAfter === '' || !Number.isFinite(seconds) || seconds < 0) {
		return PIN_LOCKOUT_FALLBACK_MINUTES;
	}
	return Math.max(1, Math.ceil(seconds / 60));
}

function verifierOf(data: unknown): PinVerifier | null {
	const verifier = (data as { pin_verifier?: unknown } | null)?.pin_verifier;
	return verifier && typeof verifier === 'object' ? (verifier as PinVerifier) : null;
}

/** Asks the store whether `pin` is this cashier's PIN (roadmap#634 CONTRACT.md). */
export async function verifyPinOnline(
	http: PinHttp,
	userId: number,
	pin: string
): Promise<OnlinePinResult> {
	try {
		const response = await http.post(PIN_ROUTE, { user_id: userId, pin });
		// A captive portal, WAF or maintenance page can answer 200: only the cashier's own user is ok.
		const data = response.data;
		const named = typeof data === 'object' && data !== null && !Array.isArray(data);
		const id = named ? (data as { id?: unknown }).id : undefined;
		const own = Number.isInteger(userId) && userId > 0 && (id === userId || id === String(userId));
		if (named && own && 'pin_verifier' in data) return { kind: 'ok', verifier: verifierOf(data) };
		log.error('The store answered the PIN check without the cashier', {
			code: ERROR_CODES.AUTH_UNEXPECTED,
			context: { status: response.status },
		});
		return { kind: 'unreachable' };
	} catch (error) {
		const { status, code, retryAfter } = failureOf(error);
		if (status === undefined || status >= 500) return { kind: 'unreachable' };
		if (code === PIN_CODES.refused) return { kind: 'wrong' };
		if (code === PIN_CODES.locked || status === 429) {
			return { kind: 'locked', minutes: lockoutMinutes(retryAfter) };
		}
		if (code === PIN_CODES.notSet) return { kind: 'no-pin' };
		log.error('The store refused the PIN check', {
			code: ERROR_CODES.AUTH_UNEXPECTED,
			context: { status, code },
		});
		return { kind: 'refused' };
	}
}
