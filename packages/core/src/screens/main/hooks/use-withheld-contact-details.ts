import { useUserCapabilities } from './use-user-capabilities';
import { dropWithheldBlanks } from './withheld-contact-details';

const identity = <T extends Record<string, unknown>>(payload: T): T => payload;

/** Identity when the cashier may see contact details (and on every pre-registry store); else dropWithheldBlanks. Stable while the flag holds. */
export function useWithholdContactBlanks(): <T extends Record<string, unknown>>(payload: T) => T {
	// Both are module-level functions, so the returned reference changes only with the flag.
	return useUserCapabilities().caps.canViewCustomerDetails ? identity : dropWithheldBlanks;
}
