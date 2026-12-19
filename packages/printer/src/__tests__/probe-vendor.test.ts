import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildSweepCandidates, sweepForPrinters } from '../discovery/network-sweep';
import { fetchStar } from '../discovery/identify-probes-fetch';
import { probeStarEndpoint, probeVendor, probeVendorEndpoint } from '../utils/probe-vendor';

describe('probeVendor', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('does not detect Star when a generic HTTP server returns 404 for WebPRNT', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes(':8008/cgi-bin/epos/service.cgi')) {
				throw new Error('No Epson endpoint');
			}
			return new Response('Not found', { status: 404 });
		});

		await expect(probeVendor('192.168.1.144')).resolves.toBeNull();
		expect(fetchMock).toHaveBeenCalledWith(
			'https://192.168.1.144/StarWebPRNT/SendMessage',
			expect.objectContaining({ method: 'GET' })
		);
	});

	it('detects Star when WebPRNT exists but rejects GET', async () => {
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes(':8008/cgi-bin/epos/service.cgi')) {
				throw new Error('No Epson endpoint');
			}
			return new Response('Method Not Allowed', { status: 405 });
		});

		await expect(probeVendor('192.168.1.144')).resolves.toBe('star');
	});

	it('annotates the plain-HTTP Epson probe as a local network target', async () => {
		const fetchMock = vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => new Response('Method Not Allowed', { status: 405 }));

		await probeVendor('192.168.1.144');

		const epsonCall = fetchMock.mock.calls.find(([input]) => String(input).includes(':8008'));
		expect(epsonCall?.[1]).toMatchObject({ targetAddressSpace: 'local' });
	});

	it('annotates the Star HTTP fallback probe as a local network target', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url.startsWith('https://')) throw new Error('TLS failure');
			if (url.includes(':8008')) throw new Error('No Epson endpoint');
			return new Response('Method Not Allowed', { status: 405 });
		});

		await expect(probeVendor('192.168.1.144')).resolves.toBe('star');

		const starHttpCall = fetchMock.mock.calls.find(([input]) =>
			String(input).startsWith('http://192.168.1.144:80/StarWebPRNT')
		);
		expect(starHttpCall?.[1]).toMatchObject({ targetAddressSpace: 'local' });
	});
});

describe('probeVendorEndpoint', () => {
	it.each([undefined, 1500])(
		'bounds the entire host probe to %s ms (default 3000)',
		async (timeoutMs) => {
			vi.useFakeTimers();
			vi.spyOn(globalThis, 'fetch').mockImplementation(
				(_, init) =>
					new Promise((_, reject) => {
						init?.signal?.addEventListener('abort', () =>
							reject(new DOMException('', 'AbortError'))
						);
					})
			);
			try {
				const result = probeVendorEndpoint('192.168.1.131', timeoutMs);
				await vi.advanceTimersByTimeAsync(timeoutMs ?? 3000);
				await expect(result).resolves.toBeNull();
				expect(vi.getTimerCount()).toBe(0);
				if (timeoutMs === 1500) {
					const startedAt = Date.now();
					const sweep = sweepForPrinters({
						hosts: buildSweepCandidates({ subnetBases: ['192.168.1'] }),
						probe: probeVendorEndpoint,
					});
					await vi.runAllTimersAsync();
					await expect(sweep).resolves.toEqual([]);
					expect(Date.now() - startedAt).toBe(15000);
				}
			} finally {
				vi.useRealTimers();
			}
		}
	);

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('reports the Epson ePOS HTTP endpoint that answered', async () => {
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url.includes(':8008/cgi-bin/epos/service.cgi')) {
				return new Response('Method Not Allowed', { status: 405 });
			}
			throw new Error('No Star endpoint');
		});

		await expect(probeVendorEndpoint('localhost')).resolves.toEqual({
			vendor: 'epson',
			port: 8008,
			protocol: 'http',
			status: 405,
		});
	});

	it('reports Star WebPRNT over HTTPS when port 443 answers', async () => {
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url.startsWith('https://')) return new Response('OK', { status: 200 });
			throw new Error('No HTTP endpoint');
		});

		await expect(probeVendorEndpoint('192.168.1.144')).resolves.toEqual({
			vendor: 'star',
			port: 443,
			protocol: 'https',
			status: 200,
		});
	});

	it('falls back to Star WebPRNT over HTTP port 80', async () => {
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url.startsWith('http://192.168.1.144:80/StarWebPRNT')) {
				return new Response('Method Not Allowed', { status: 405 });
			}
			throw new Error('unreachable');
		});

		await expect(probeVendorEndpoint('192.168.1.144')).resolves.toEqual({
			vendor: 'star',
			port: 80,
			protocol: 'http',
			status: 405,
		});
	});

	it('still tries Star WebPRNT over HTTP when the HTTPS attempt never settles', async () => {
		// A host that silently drops 443: no answer, no refusal. Before the HTTPS attempt had its own
		// slice it spent the whole shared deadline and the http fallback never ran.
		vi.useFakeTimers();
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
			const url = String(input);
			if (url.startsWith('https://')) {
				return new Promise((_, reject) => {
					init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
				});
			}
			if (url.includes(':8008/cgi-bin/epos/service.cgi')) {
				return Promise.reject(new Error('No Epson endpoint'));
			}
			return Promise.resolve(new Response('Method Not Allowed', { status: 405 }));
		});
		try {
			const result = probeVendorEndpoint('192.168.1.145');
			await vi.advanceTimersByTimeAsync(3000);
			await expect(result).resolves.toEqual({
				vendor: 'star',
				port: 80,
				protocol: 'http',
				status: 405,
			});
			expect(fetchMock).toHaveBeenCalledWith(
				'http://192.168.1.145:80/StarWebPRNT/SendMessage',
				expect.objectContaining({ method: 'GET' })
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('finds the dev virtual Star printer on HTTP port 8008', async () => {
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url.startsWith('http://localhost:8008/StarWebPRNT')) {
				return new Response('Method Not Allowed', { status: 405 });
			}
			throw new Error('unreachable');
		});

		await expect(probeVendorEndpoint('localhost')).resolves.toEqual({
			vendor: 'star',
			port: 8008,
			protocol: 'http',
			status: 405,
		});
	});
});

describe('probeStarEndpoint', () => {
	// A host that never answers: the request settles only when its own signal aborts.
	const hang = (init?: RequestInit) =>
		new Promise<Response>((_, reject) => {
			init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
		});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('finds WebPRNT on the typed HTTP port before trying HTTPS', async () => {
		const request = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response('', { status: 405 }));

		await expect(fetchStar('192.168.1.150', 8019)).resolves.toEqual({
			vendor: 'star',
			port: 8019,
			protocol: 'http',
			status: 405,
		});
		expect(request).toHaveBeenCalledTimes(1);
		expect(request).toHaveBeenCalledWith(
			'http://192.168.1.150:8019/StarWebPRNT/SendMessage',
			expect.objectContaining({ method: 'GET', targetAddressSpace: 'local' })
		);
	});

	it('tries 443, 80 and 8008 in order when the typed port refuses', async () => {
		const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refused'));

		await expect(probeStarEndpoint('192.168.1.150', undefined, 8019)).resolves.toBeNull();
		expect(request.mock.calls.map(([url]) => url)).toEqual([
			'http://192.168.1.150:8019/StarWebPRNT/SendMessage',
			'https://192.168.1.150/StarWebPRNT/SendMessage',
			'http://192.168.1.150:80/StarWebPRNT/SendMessage',
			'http://192.168.1.150:8008/StarWebPRNT/SendMessage',
		]);
		expect(request.mock.calls[0]?.[1]?.signal).toBe(request.mock.calls[2]?.[1]?.signal);
	});

	it.each([
		['probeStarEndpoint', probeStarEndpoint],
		["identify's fetchStar", fetchStar],
	])(
		'%s returns HTTPS WebPRNT at once while :8008 never settles, never asking Epson',
		async (_, probe) => {
			// identify bounds fetchStar by its HTTP deadline (2 800 ms by default); a Star probe that also
			// waited on the Epson port ran to the 3 000 ms vendor abort and lost the WebPRNT lane.
			vi.useFakeTimers();
			const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
				const url = String(input);
				if (url === 'https://192.168.1.150/StarWebPRNT/SendMessage') {
					return Promise.resolve(new Response('OK', { status: 200 }));
				}
				return hang(init);
			});
			let settled: unknown = 'pending';
			void probe('192.168.1.150').then((endpoint) => (settled = endpoint));
			await vi.advanceTimersByTimeAsync(100);
			expect(settled).toEqual({ vendor: 'star', port: 443, protocol: 'https', status: 200 });
			const asked = fetchMock.mock.calls.map(([input]) => String(input));
			expect(asked.some((url) => url.includes('/cgi-bin/epos/service.cgi'))).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		}
	);

	it('still finds the http-80 fallback when the HTTPS attempt never settles', async () => {
		vi.useFakeTimers();
		vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
			const url = String(input);
			if (url === 'http://192.168.1.151:80/StarWebPRNT/SendMessage') {
				return Promise.resolve(new Response('Method Not Allowed', { status: 405 }));
			}
			return hang(init);
		});
		const result = probeStarEndpoint('192.168.1.151');
		// Past the HTTPS slice (STAR_HTTPS_ATTEMPT_MS, 1 200 ms) and well inside the shared 3 000 ms.
		await vi.advanceTimersByTimeAsync(1_300);
		await expect(result).resolves.toEqual({
			vendor: 'star',
			port: 80,
			protocol: 'http',
			status: 405,
		});
		expect(vi.getTimerCount()).toBe(0);
	});
});
