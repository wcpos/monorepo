import { buildEposXml, parseEposResponse } from './epson-epos-protocol';
import { printerLogger } from '../logger';

type EposPostFn = (
	port: number,
	path: string,
	xml: string,
	timeoutMs: number
) => Promise<{ status: number; body: string }>;

const EPOS_PATH = '/cgi-bin/epos/service.cgi?devid=local_printer&timeout=4000';
const PROBE_TIMEOUT_MS = 4_000;
// For Star, 1,000 ms on the typed port leaves room for 1,200 ms on HTTPS and a try
// on HTTP port 80 within identify's 2,800 ms HTTP budget.
export const TYPED_PORT_ATTEMPT_MS = 1_000;
export const EPOS_HTTP_PORTS: readonly number[] = [443, 8043, 80, 8008];

export async function probeEposEndpoint(
	host: string,
	postFn: EposPostFn,
	typedPort?: number
): Promise<number | null> {
	const ports =
		typedPort !== undefined && !EPOS_HTTP_PORTS.includes(typedPort)
			? [typedPort, ...EPOS_HTTP_PORTS]
			: EPOS_HTTP_PORTS;
	for (const port of ports) {
		const startedAt = Date.now();
		try {
			const timeoutMs = EPOS_HTTP_PORTS.includes(port) ? PROBE_TIMEOUT_MS : TYPED_PORT_ATTEMPT_MS;
			const response = await postFn(port, EPOS_PATH, buildEposXml(''), timeoutMs);
			if (response.status < 200 || response.status >= 300) {
				printerLogger.debug('ePOS port probe', {
					context: { host, port, outcome: response.status, elapsedMs: Date.now() - startedAt },
				});
				continue;
			}
			try {
				parseEposResponse(response.body);
			} catch (error) {
				// 8043 answers `Welcome to socket.io.` (ePOS-Device, not ePOS-Print) and 80 can answer
				// the printer's web page. Both are a 2xx that would look like a lane; only the missing
				// `<response>` element keeps them out, and the rejection has to say so or a port that
				// answered the wrong thing reads exactly like a port that was never probed.
				printerLogger.info('ePOS endpoint rejected', {
					context: {
						host,
						port,
						reason: error instanceof Error ? error.message : String(error),
						elapsedMs: Date.now() - startedAt,
					},
				});
				continue;
			}
			printerLogger.debug('ePOS port probe', {
				context: { host, port, outcome: 'ok', elapsedMs: Date.now() - startedAt },
			});
			printerLogger.info('ePOS port selected', { context: { host, port } });
			return port;
		} catch (error) {
			printerLogger.debug('ePOS port probe', {
				context: {
					host,
					port,
					outcome: error instanceof Error ? error.name : 'UnknownError',
					// First line of the message only: enough to tell refused / timeout / certificate apart.
					cause:
						error instanceof Error ? error.message.split('\n')[0]?.slice(0, 160) : String(error),
					elapsedMs: Date.now() - startedAt,
				},
			});
			// A transport error or non-ePOS response only disqualifies this port.
		}
	}
	printerLogger.info('No ePOS port', { context: { host } });
	return null;
}
