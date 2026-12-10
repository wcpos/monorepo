/**
 * STUB: waits on roadmap#634 (woocommerce-pos, lane `next`) to name how the OAuth login
 * redirect carries `pin_verifier`. The redirect's params are flat URL strings and CONTRACT.md
 * does not fix the encoding; when #634 lands, this function is the only change.
 *
 * Until then: a plain object or `null` is passed on, anything else (a string included) is
 * treated as absent.
 */
export function readLoginPinVerifier(params: Record<string, unknown>): unknown | undefined {
	const value = params.pin_verifier;
	if (value === null) return null;
	if (typeof value !== 'object' || Array.isArray(value)) return undefined;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null ? value : undefined;
}
