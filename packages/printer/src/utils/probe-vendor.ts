import { printerLogger } from '../logger';
import { TYPED_PORT_ATTEMPT_MS } from '../transport/epos-endpoint';
import { withTargetAddressSpace } from './local-fetch';

// Manual vendor detection allows slower printers three seconds to answer.
const VENDOR_PROBE_TIMEOUT_MS = 3000;
// A printer that serves WebPRNT over HTTPS answers within a second on a LAN; past this the
// attempt is a host dropping 443 silently, and the http fallback needs what is left.
const STAR_HTTPS_ATTEMPT_MS = 1_200;

/**
 * A vendor web-print endpoint that answered an HTTP probe.
 *
 * `port`/`protocol` describe the endpoint that actually responded, so callers
 * can configure the printer with a port the browser can genuinely reach —
 * web printing never uses raw TCP 9100. `status` is the HTTP status that
 * decided it, which identify copies onto the port it reports.
 */
export interface ProbedEndpoint {
	vendor: 'epson' | 'star';
	port: number;
	protocol: 'http' | 'https';
	status: number;
}

/**
 * Probe a network host to auto-detect the printer vendor.
 *
 * Sends lightweight HTTP requests to the known Epson ePOS and Star
 * WebPRNT endpoints. Endpoint-level HTTP responses confirm the vendor,
 * including method rejections from printer endpoints that only accept POST.
 * Missing paths such as generic web-server 404s are not treated as matches.
 */
export async function probeVendor(host: string): Promise<'epson' | 'star' | null> {
	const endpoint = await probeVendorEndpoint(host);
	return endpoint?.vendor ?? null;
}

/**
 * Like {@link probeVendor}, but also reports which web endpoint responded.
 */
export async function probeVendorEndpoint(
	host: string,
	timeoutMs = VENDOR_PROBE_TIMEOUT_MS
): Promise<ProbedEndpoint | null> {
	const controller = new AbortController();
	// Share one deadline so Star fallback attempts cannot multiply scan time.
	const id = setTimeout(() => controller.abort(), timeoutMs);
	// Every status this host answered with, so an undecided probe says what it saw.
	const statusesSeen: string[] = [];

	const probeEpson = async (): Promise<ProbedEndpoint | null> => {
		const url = `http://${host}:8008/cgi-bin/epos/service.cgi`;
		try {
			const response = await fetch(
				url,
				withTargetAddressSpace(url, { method: 'GET', signal: controller.signal })
			);
			statusesSeen.push(`epos-print:8008=${response.status}`);
			return isEndpointPresent(response)
				? { vendor: 'epson', port: 8008, protocol: 'http', status: response.status }
				: null;
		} catch {
			return null;
		}
	};

	const probeStar = () => probeStarWith(host, controller.signal, statusesSeen);

	try {
		const [epson, star] = await Promise.all([probeEpson(), probeStar()]);
		const endpoint = epson ?? star ?? null;
		logProbeResult(host, endpoint, statusesSeen);
		return endpoint;
	} finally {
		clearTimeout(id);
	}
}

/** The Star half of {@link probeVendorEndpoint} alone, for callers that probe Epson themselves. */
export async function probeStarEndpoint(
	host: string,
	timeoutMs = VENDOR_PROBE_TIMEOUT_MS,
	typedPort?: number
): Promise<ProbedEndpoint | null> {
	const controller = new AbortController();
	const id = setTimeout(() => controller.abort(), timeoutMs);
	const statusesSeen: string[] = [];
	try {
		const endpoint = await probeStarWith(host, controller.signal, statusesSeen, typedPort);
		logProbeResult(host, endpoint, statusesSeen);
		return endpoint;
	} finally {
		clearTimeout(id);
	}
}

async function probeStarWith(
	host: string,
	signal: AbortSignal,
	statusesSeen: string[],
	typedPort?: number
): Promise<ProbedEndpoint | null> {
	if (typedPort !== undefined && ![443, 80, 8008].includes(typedPort)) {
		const typed = new AbortController();
		const abortTyped = () => typed.abort();
		signal.addEventListener('abort', abortTyped);
		const typedTimer = setTimeout(abortTyped, TYPED_PORT_ATTEMPT_MS);
		try {
			const endpoint = await probeHttp([typedPort], typed.signal);
			if (endpoint || signal.aborted) return endpoint;
		} finally {
			clearTimeout(typedTimer);
			signal.removeEventListener('abort', abortTyped);
		}
	}
	// The HTTPS attempt has its own, shorter abort (still tied to the shared one), so a host that
	// silently drops 443 leaves time for the http fallback inside the same overall deadline.
	const https = new AbortController();
	const abortHttps = () => https.abort();
	signal.addEventListener('abort', abortHttps);
	const httpsTimer = setTimeout(abortHttps, STAR_HTTPS_ATTEMPT_MS);
	try {
		const response = await fetch(`https://${host}/StarWebPRNT/SendMessage`, {
			method: 'GET',
			signal: https.signal,
		});
		statusesSeen.push(`webprnt:443=${response.status}`);
		return isEndpointPresent(response)
			? { vendor: 'star', port: 443, protocol: 'https', status: response.status }
			: null;
	} catch {
		// Star printers on HTTPS with self-signed certs will fail in
		// browsers due to certificate rejection. Try HTTP as fallback —
		// port 80 is the WebPRNT default; 8008 covers the dev virtual
		// printer (VP_VENDOR=star VP_HTTP_PORT=8008).
		return await probeHttp([80, 8008], signal);
	} finally {
		clearTimeout(httpsTimer);
		signal.removeEventListener('abort', abortHttps);
	}

	async function probeHttp(
		ports: number[],
		httpSignal: AbortSignal
	): Promise<ProbedEndpoint | null> {
		for (const port of ports) {
			if (httpSignal.aborted) return null;
			const httpUrl = `http://${host}:${port}/StarWebPRNT/SendMessage`;
			try {
				const response = await fetch(
					httpUrl,
					withTargetAddressSpace(httpUrl, { method: 'GET', signal: httpSignal })
				);
				statusesSeen.push(`webprnt:${port}=${response.status}`);
				if (isEndpointPresent(response)) {
					return { vendor: 'star', port, protocol: 'http', status: response.status };
				}
			} catch {
				// keep trying the next HTTP port
			}
		}
		return null;
	}
}

function logProbeResult(host: string, endpoint: ProbedEndpoint | null, statusesSeen: string[]) {
	if (endpoint) {
		printerLogger.debug('Vendor probe decided', {
			context: {
				host,
				vendor: endpoint.vendor,
				port: endpoint.port,
				protocol: endpoint.protocol,
				status: endpoint.status,
			},
		});
	} else {
		printerLogger.debug('Vendor probe undecided', { context: { host, statusesSeen } });
	}
}

function isEndpointPresent(response: Response): boolean {
	return response.status !== 404 && response.status < 500;
}
