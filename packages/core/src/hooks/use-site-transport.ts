import { useDocField } from '@wcpos/query';
import { type SiteTransport, siteTransportOf } from '@wcpos/utils/request-preamble';
import type { ReadonlySiteRecord } from '@wcpos/query/user-db';

/**
 * The site's transport profile, live: a verdict flip on the site record re-renders with a new
 * profile. useDocField hands back the same object while the profile is deep-equal, so it is a
 * stable memo dependency.
 */
export function useSiteTransport(site: ReadonlySiteRecord): SiteTransport {
	return useDocField(site, (value) => siteTransportOf(value));
}
