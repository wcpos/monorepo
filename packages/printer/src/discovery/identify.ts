// Doctrine: packages/printer/README.md — identify classifies what a printer ANSWERS; a label must
// never come from the name alone, and "no response" is an outcome of its own. Lessons log lives there.
import { EPOS_HTTP_PORTS, probeEposEndpoint } from '../transport/epos-endpoint';
import { parseEposResponse } from '../transport/epson-epos-protocol';
import { type DiscoveredPrinter } from '../types';
import { printerLogger } from '../logger';
import { identifyModel } from './identify-models';
type Vendor = 'epson' | 'star' | 'generic' | null;
type TcpState = 'open' | 'closed' | 'filtered' | 'error';
type PortProtocol =
	'epos-print' | 'webprnt' | 'raw' | 'raw-tls' | 'ipp' | 'http' | 'unknown' | null;
export interface PrinterIdentity {
	vendor: Vendor;
	model?: string;
	lane: {
		port: number;
		protocol: 'epos-print' | 'webprnt' | 'raw' | 'raw-tls';
		encrypted: boolean;
	} | null;
	ports: {
		port: number;
		state: TcpState;
		protocol: PortProtocol;
		latencyMs?: number;
		/** HTTP status the ePOS/WebPRNT probe got back, when the port answered one. */
		httpStatus?: number;
	}[];
	securePrinting?: boolean;
	columns?: number;
	notReceiptPrinter?: boolean;
}
export type LaneProtocol = NonNullable<PrinterIdentity['lane']>['protocol'];

export interface IdentifyProbes {
	/**
	 * Lane protocols this platform's network print path can actually use. `identity.lane` always
	 * reports the best lane the printer offers; its port is copied onto the profile only when the
	 * platform can print on it (Electron sends Star raw, native sends everything raw). Omitted =
	 * every lane is printable.
	 */
	printableLanes?: ReadonlySet<LaneProtocol>;
	connectTcp?: (host: string, port: number, timeoutMs: number) => Promise<TcpState>;
	postEpos: (
		host: string,
		port: number,
		path: string,
		xml: string,
		timeoutMs: number
	) => Promise<{ status: number; body: string }>;
	fetchStar: (
		host: string,
		typedPort?: number
	) => Promise<{ port: number; protocol: 'http' | 'https'; status?: number } | null>;
}
const EXPIRED = Symbol('expired');
/**
 * Time kept back from the HTTP probes for raw 9100/631. A raw TCP connect on a LAN answers in well
 * under a second; without the reserve, a host that silently drops HTTPS spent the whole budget on
 * that probe and the raw probes never ran, so a working raw printer read "No connection".
 */
const RAW_PROBE_RESERVE_MS = 1_200;

export function canPrintLane(protocol: LaneProtocol, probes: IdentifyProbes): boolean {
	return probes.printableLanes?.has(protocol) ?? true;
}

function eposFailureState(error: unknown): TcpState {
	if (error === EXPIRED) return 'filtered';
	const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
	if (/abort|timed?\s*out/i.test(message)) return 'filtered';
	if (/refused|closed/i.test(message)) return 'closed';
	return 'error';
}

async function beforeDeadline<T>(deadline: number, task: () => Promise<T>) {
	const remaining = deadline - Date.now();
	if (remaining <= 0) return EXPIRED;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			task(),
			new Promise<typeof EXPIRED>((resolve) => {
				timer = setTimeout(() => resolve(EXPIRED), remaining);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
export async function identifyPrinter(
	host: string,
	hints: { name?: string; vendor?: Vendor },
	probes: IdentifyProbes,
	opts: { timeoutMs?: number; port?: number } = {}
): Promise<PrinterIdentity> {
	const startedAt = Date.now();
	const deadline = startedAt + (opts.timeoutMs ?? 4_000);
	// The HTTP probes stop short of the deadline so the raw probes, which still run only after them,
	// keep a slice of their own.
	const httpDeadline = deadline - RAW_PROBE_RESERVE_MS;
	const httpPort = probes.connectTcp || opts.port === 9100 ? undefined : opts.port;
	const rawPort =
		probes.connectTcp &&
		opts.port !== undefined &&
		![...EPOS_HTTP_PORTS, 631, 9143].includes(opts.port)
			? opts.port
			: 9100;
	const ports: PrinterIdentity['ports'] = [];
	const namedVendor = vendorFromName(hints.name);
	const hintedVendor =
		hints.vendor && hints.vendor !== 'generic' ? hints.vendor : (namedVendor ?? hints.vendor);
	let eposPort: number | null = null;
	let rawOpen = false;
	const tcp = async (port: number) => {
		if (!probes.connectTcp) return;
		try {
			const state = await beforeDeadline(deadline, () =>
				probes.connectTcp!(host, port, Math.max(0, deadline - Date.now()))
			);
			if (state === EXPIRED) return;
			ports.push({
				port,
				state,
				protocol: port === 631 ? 'ipp' : port === 9143 ? 'raw-tls' : 'raw',
			});
			if (port === rawPort) rawOpen = state === 'open';
		} catch {
			ports.push({ port, state: 'error', protocol: null });
		}
	};
	const eposStatusByPort = new Map<number, number>();
	const epsonTask = (async () => {
		let request: { path: string; xml: string } | undefined;
		const post = async (port: number, path: string, xml: string, timeoutMs: number) => {
			request = { path, xml };
			try {
				const response = await beforeDeadline(httpDeadline, () =>
					probes.postEpos(host, port, path, xml, Math.min(timeoutMs, httpDeadline - Date.now()))
				);
				if (response === EXPIRED) throw EXPIRED;
				eposStatusByPort.set(port, response.status);
				// A port that answered but refused (503 held/busy, 404 ePOS off) is a signature in its
				// own right; without this row a held printer read exactly like one never probed.
				if (response.status < 200 || response.status >= 300)
					ports.push({ port, state: 'open', protocol: 'epos-print', httpStatus: response.status });
				return response;
			} catch (error) {
				ports.push({ port, state: eposFailureState(error), protocol: 'epos-print' });
				throw error;
			}
		};
		eposPort = await probeEposEndpoint(host, post, httpPort);
		if (eposPort === null) return;
		ports.push({
			port: eposPort,
			state: 'open',
			protocol: 'epos-print',
			...httpStatusOf(eposStatusByPort.get(eposPort)),
		});
		if (eposPort === 443 && request) {
			try {
				const response = await beforeDeadline(httpDeadline, () =>
					probes.postEpos(host, 80, request!.path, request!.xml, httpDeadline - Date.now())
				);
				if (response === EXPIRED) throw EXPIRED;
				if (response.status >= 200 && response.status < 300) {
					parseEposResponse(response.body);
					ports.push({
						port: 80,
						state: 'open',
						protocol: 'epos-print',
						httpStatus: response.status,
					});
				}
			} catch (error) {
				ports.push({ port: 80, state: eposFailureState(error), protocol: 'epos-print' });
			}
		}
	})();
	const starTask = (async () => {
		try {
			const result = await beforeDeadline(httpDeadline, () =>
				httpPort === undefined ? probes.fetchStar(host) : probes.fetchStar(host, httpPort)
			);
			if (result === EXPIRED || !result) return null;
			ports.push({
				port: result.port,
				state: 'open',
				protocol: 'webprnt',
				...httpStatusOf(result.status),
			});
			return result;
		} catch {
			return null;
		}
	})();
	// HTTP lanes first, raw ports only when nothing answered. Any bytes on raw 9100 — even a
	// 3-byte DLE EOT status request — are a "job" to a RED-era Epson with Secure Printing on,
	// which then quarantines every lane (ePOS included) for ~4 minutes (wcpos/monorepo#1597).
	// So a printer that answers ePOS or WebPRNT is never touched on 9100, and neither is one
	// that already looks like an Epson from its name: an Epson whose ePOS-Print is off or busy
	// (443 answering 503 was seen live, wcpos/roadmap#136) still quarantines on a raw touch.
	// 9143 (TLS raw) is not probed at all until there is a TLS raw lane to use it.
	const [, star] = await Promise.all([epsonTask, starTask]);
	const rawProbeSkipReason = eposPort
		? 'epos-print answered'
		: star
			? 'webprnt answered'
			: hintedVendor === 'epson'
				? 'epson hint — a raw touch quarantines every lane'
				: null;
	if (rawProbeSkipReason) {
		printerLogger.debug('Raw probe skipped', {
			context: { host, ports: [rawPort, 631], reason: rawProbeSkipReason },
		});
	} else {
		await Promise.all([tcp(rawPort), tcp(631)]);
	}
	const lane: PrinterIdentity['lane'] = eposPort
		? {
				port: eposPort,
				protocol: 'epos-print',
				encrypted: eposPort === 443 || eposPort === 8043,
			}
		: star
			? { port: star.port, protocol: 'webprnt', encrypted: star.protocol === 'https' }
			: rawOpen
				? { port: rawPort, protocol: 'raw', encrypted: false }
				: null;
	const vendor: Vendor = eposPort
		? 'epson'
		: star
			? 'star'
			: rawOpen
				? (hintedVendor ?? 'generic')
				: (hintedVendor ?? null);
	const vendorSource =
		eposPort || star
			? 'probe'
			: hints.vendor && hints.vendor !== 'generic'
				? 'discovery'
				: namedVendor
					? 'name'
					: hints.vendor
						? 'discovery'
						: 'none';
	const ippOpen = ports.some((entry) => entry.port === 631 && entry.state === 'open');
	// Only raw/IPP results say whether a *named* host is a receipt printer at all; refused ePOS
	// candidates on an Epson whose ePOS-Print is off prove nothing (its raw ports were skipped).
	const nonEposPorts = ports.filter((entry) => entry.protocol !== 'epos-print');
	const namedClosed =
		!!hints.name &&
		nonEposPorts.length > 0 &&
		nonEposPorts.every(({ state }) => state === 'closed' || state === 'error');
	const identity: PrinterIdentity = {
		vendor,
		...identifyModel(hints.name),
		lane,
		ports,
		...(eposPort
			? {
					securePrinting:
						eposPort === 443 &&
						!ports.some(
							(entry) =>
								entry.port === 80 && entry.protocol === 'epos-print' && entry.state === 'open'
						),
				}
			: {}),
		...(lane ? {} : { notReceiptPrinter: ippOpen || namedClosed }),
	};
	printerLogger.info('Printer identified', {
		context: {
			host,
			vendor,
			vendorSource,
			lane: lane ? { port: lane.port, protocol: lane.protocol } : null,
			// The ports array as identify built it — httpStatus included, so a merchant's copied
			// report says which status decided the lane.
			ports,
			elapsedMs: Date.now() - startedAt,
		},
	});
	return identity;
}
/** Optional-property spread: an absent status must not become an explicit `httpStatus: undefined`. */
function httpStatusOf(status: number | undefined): { httpStatus?: number } {
	return status === undefined ? {} : { httpStatus: status };
}
function vendorFromName(name?: string): Vendor {
	if (/epson|\bTM-/i.test(name ?? '')) return 'epson';
	if (/star|\b(TSP|mC-Print|mPOP|SM-)/i.test(name ?? '')) return 'star';
	return null;
}
export async function identifyDiscoveredPrinters(
	printers: DiscoveredPrinter[],
	probes: IdentifyProbes
): Promise<DiscoveredPrinter[]> {
	const identified = [...printers];
	const pending = printers
		.map((printer, index) => ({ printer, index }))
		// A vendor-SDK row (it carries a native interface type) is addressed by its SDK identifier,
		// not a host: probing it reads every port as closed and labels a Star LAN printer "office".
		.filter(
			({ printer }) =>
				printer.connectionType === 'network' && !printer.identity && !printer.nativeInterfaceType
		);
	for (let offset = 0; offset < pending.length; offset += 4) {
		await Promise.all(
			pending.slice(offset, offset + 4).map(async ({ printer, index }) => {
				const identity = await identifyPrinter(
					printer.address,
					{ name: printer.name, vendor: printer.vendor },
					probes
				);
				identified[index] = {
					...printer,
					identity,
					vendor:
						identity.vendor && identity.vendor !== 'generic' ? identity.vendor : printer.vendor,
					...(identity.lane && canPrintLane(identity.lane.protocol, probes)
						? { port: identity.lane.port }
						: {}),
				};
			})
		);
	}
	return identified;
}
