import * as React from 'react';

import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { DiscoveredPrinter, DiscoveryError } from '@wcpos/printer';

import { isWindowsPlatform } from '../dialog/connection/is-windows';
import { DEFAULT_FORM_VALUES } from '../schema';
import {
	classifyPrinter,
	type SetupPlatform,
	troubleReasonFor,
	usePrinterSetupFlow,
} from './use-printer-setup-flow';

jest.mock('../dialog/connection/is-windows', () => ({ isWindowsPlatform: jest.fn(() => false) }));
const mockQueryUsbModel = jest.fn(async (_address: string): Promise<string | null> => null);
const mockResolveColumns = jest.fn<
	Promise<{ columns: number | undefined; source: 'printer' | 'model' | 'default' }>,
	[unknown]
>();
jest.mock('@wcpos/printer', () => ({
	resolveNativePrinterColumns: (input: unknown) => mockResolveColumns(input),
	queryUsbPrinterModel: (address: string) => mockQueryUsbModel(address),
	identifyModel: jest.requireActual('@wcpos/printer/discovery/identify-models').identifyModel,
	canPrintLane: (protocol: string) => ['epos-print', 'raw'].includes(protocol),
	createIdentifyProbes: () => ({}),
	identifyPrinter: jest.fn(),
	isPrinterConnectionError: () => false,
	isStarLanSdkProfile: jest.requireActual('@wcpos/printer/transport/star-lan-sdk')
		.isStarLanSdkProfile,
	describeStatus: jest.requireActual('@wcpos/printer/transport/escpos-status').describeStatus,
}));
const epson: DiscoveredPrinter = {
	id: 'epson',
	name: 'Epson',
	address: '192.168.1.10',
	connectionType: 'network',
	identity: {
		vendor: 'epson',
		columns: 48,
		ports: [],
		lane: { port: 443, protocol: 'epos-print', encrypted: true },
	},
};
let renderer: ReactTestRenderer;
let flow: ReturnType<typeof usePrinterSetupFlow>;
const okStatus = {
	online: true,
	coverOpen: false,
	paperOut: false,
	paperNearEnd: false,
	error: false,
	raw: [0x16, 0x12, 0x12],
};
const paperOutStatus = { ...okStatus, online: false, paperOut: true, raw: [0x1e, 0x32, 0x72] };
const printerService = {
	testPrint: jest.fn<Promise<{ status: typeof okStatus | null }>, []>(async () => ({
		status: null,
	})),
};
const persist = jest.fn(async () => 'saved-id');
const stopScan = jest.fn();
const enumerateUsb = jest.fn<Promise<DiscoveredPrinter[]>, []>();
const enumerateSerial = jest.fn<Promise<DiscoveredPrinter[]>, []>();
const usb: DiscoveredPrinter = {
	id: 'usb-device',
	name: 'TM-m30III',
	address: 'usb:1208:3605:1:2',
	connectionType: 'usb',
	vendor: 'epson',
	nativeInterfaceType: 'USB',
};
let publishPrinters: (printers: DiscoveredPrinter[]) => void;
async function scan(printers: DiscoveredPrinter[], platform: SetupPlatform = 'electron') {
	function Harness() {
		const [found, setFound] = React.useState<DiscoveredPrinter[]>([]);
		// Expose discovery updates to the test outside rendering.
		React.useEffect(() => {
			publishPrinters = setFound;
		}, []);
		const [error, setError] = React.useState<DiscoveryError | null>(null);
		// Test harness: expose the hook result to the test body.
		// eslint-disable-next-line react-compiler/react-compiler
		flow = usePrinterSetupFlow(
			{
				discovery: {
					printers: found,
					isScanning: false,
					error,
					connectUsbDevice: async () => {
						const devices = await enumerateUsb();
						setFound((prev) => [...prev, ...devices]);
					},
					connectSerialDevice: async () => {
						try {
							const devices = await enumerateSerial();
							setFound((prev) => [...prev, ...devices]);
						} catch {
							setError({ code: 'discovery-failed' });
						}
					},
					stopScan,
					startScan: async () => {
						setFound((prev) => [...prev, ...printers]);
					},
				},
				printerService,
				persist,
				t: (key) => key,
				printerCount: 0,
			},
			{ platform }
		);
		return null;
	}
	await act(async () => {
		renderer = create(React.createElement(Harness));
	});
	await act(async () => {
		await flow.start();
	});
}
beforeAll(() => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});
beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(isWindowsPlatform).mockReturnValue(false);
	enumerateUsb.mockResolvedValue([]);
	enumerateSerial.mockResolvedValue([]);
	mockResolveColumns.mockResolvedValue({ columns: undefined, source: 'default' });
});
afterEach(() => {
	act(() => renderer?.unmount());
});

it('pre-selects one Epson, prints on request, then saves its identified profile', async () => {
	await scan([epson, epson]);
	expect(flow.state.phase).toBe('results');
	expect(flow.state.found).toHaveLength(1);
	expect(flow.state.selected?.address).toBe(epson.address);
	expect(printerService.testPrint).not.toHaveBeenCalled();
	await act(async () => {
		await flow.testPrint();
	});
	expect(flow.state.phase).toBe('asking');
	expect(printerService.testPrint).toHaveBeenCalledWith(
		expect.objectContaining({ port: 443, vendor: 'epson', columns: 48 }),
		{ openDrawer: false }
	);
	await act(async () => {
		await flow.answer('ok');
	});
	expect(flow.state.phase).toBe('saved');
	expect(persist).toHaveBeenCalledWith(
		expect.objectContaining({ port: 443, vendor: 'epson', columns: 48, isDefault: true })
	);
});
it('shows an error when saving the printer profile fails', async () => {
	await scan([epson]);
	await act(async () => {
		await flow.testPrint();
	});
	persist.mockRejectedValueOnce(new Error('Database unavailable'));
	await act(async () => {
		await flow.answer('ok');
	});
	expect(flow.state.phase).toBe('error');
	expect(flow.state.failure).toEqual({ message: 'Database unavailable', diagnostics: null });
});
it('lists two printers and prints only the selected one', async () => {
	await scan([epson, { ...epson, id: 'second', address: '192.168.1.11' }]);
	expect(flow.state.phase).toBe('results');
	expect(printerService.testPrint).not.toHaveBeenCalled();
	let finish!: () => void;
	printerService.testPrint.mockImplementationOnce(
		() =>
			new Promise<{ status: null }>((resolve) => {
				finish = () => resolve({ status: null });
			})
	);
	act(() => {
		flow.select(epson);
		void flow.testPrint();
	});
	expect(flow.state.phase).toBe('printing');
	await act(async () => {
		finish();
	});
	expect(flow.state.phase).toBe('asking');
});
it('cycles a short ruler from 42 to 48 and prints a second page', async () => {
	await scan([{ ...epson, identity: { ...epson.identity!, columns: 42 } }]);
	await act(async () => {
		await flow.testPrint();
	});
	await act(async () => {
		await flow.answer('short');
	});
	expect(flow.state.phase).toBe('width');
	await act(async () => {
		await flow.chooseWidth(48);
	});
	expect(flow.state.columns).toBe(48);
	expect(flow.state.profileDraft.columns).toBe(48);
	expect(flow.state.testPages).toBe(2);
	expect(printerService.testPrint).toHaveBeenLastCalledWith(
		expect.objectContaining({ columns: 48 }),
		{ openDrawer: false }
	);
});
it('lists an office printer without testing it', async () => {
	const office = {
		...epson,
		identity: { vendor: null, lane: null, ports: [], notReceiptPrinter: true },
	};
	await scan([office]);
	expect(flow.state.phase).toBe('results');
	expect(classifyPrinter(flow.state.found[0])).toBe('notprinter');
	expect(printerService.testPrint).not.toHaveBeenCalled();
});
it('saves an office printer the cashier chose to use anyway, address, vendor and port', async () => {
	const office: DiscoveredPrinter = {
		id: 'office',
		name: 'Back office',
		address: '192.168.1.60',
		connectionType: 'network',
		port: 9100,
		vendor: 'star',
		identity: { vendor: null, lane: null, ports: [], notReceiptPrinter: true },
	};
	await scan([office]);
	expect(classifyPrinter(office)).toBe('notprinter');
	expect(flow.state.selected).toBeUndefined();
	act(() => flow.selectAnyway(office));
	expect(flow.state.selected?.address).toBe(office.address);
	expect(flow.state.usedAnyway).toBe(true);
	// The override selects; the test page is still the cashier's tap.
	expect(printerService.testPrint).not.toHaveBeenCalled();
	await act(async () => {
		await flow.testPrint();
	});
	await act(async () => {
		await flow.answer('ok');
	});
	expect(flow.state.phase).toBe('saved');
	expect(persist).toHaveBeenCalledWith(
		expect.objectContaining({ address: '192.168.1.60', vendor: 'star', port: 9100 })
	);
});
it('checks the typed web port and keeps it when the cashier uses an unanswered address anyway', async () => {
	const { identifyPrinter } = jest.requireMock('@wcpos/printer') as { identifyPrinter: jest.Mock };
	identifyPrinter.mockResolvedValueOnce({ vendor: null, lane: null, ports: [] });
	await scan([], 'web');
	await act(async () => {
		await flow.checkAddress({ ...flow.state.profileDraft, address: '192.168.1.70', port: 8019 });
	});
	expect(identifyPrinter).toHaveBeenCalledWith(
		'192.168.1.70',
		expect.anything(),
		expect.anything(),
		{ port: 8019 }
	);
	act(() => flow.selectAnyway(flow.state.found[0]!));
	expect(flow.state.profileDraft.port).toBe(8019);
});

it('keeps the typed port when the cashier uses a checked no-connection printer anyway', async () => {
	const { identifyPrinter } = jest.requireMock('@wcpos/printer') as { identifyPrinter: jest.Mock };
	identifyPrinter.mockResolvedValueOnce({ vendor: null, lane: null, ports: [] });
	await scan([]);
	await act(async () => {
		await flow.checkAddress({
			...DEFAULT_FORM_VALUES,
			name: 'Counter',
			address: '192.168.1.70',
			port: 9101,
		});
	});
	const checked = flow.state.found.find((p) => p.address === '192.168.1.70');
	expect(checked).toBeDefined();
	act(() => flow.selectAnyway(checked!));
	expect(flow.state.usedAnyway).toBe(true);
	expect(flow.state.profileDraft).toMatchObject({
		name: 'Counter',
		address: '192.168.1.70',
		port: 9101,
	});
	// A row at another address is a different printer: it still starts from the defaults.
	const office: DiscoveredPrinter = {
		id: 'office',
		name: 'Back office',
		address: '192.168.1.60',
		connectionType: 'network',
		identity: { vendor: null, lane: null, ports: [], notReceiptPrinter: true },
	};
	act(() => flow.selectAnyway(office));
	expect(flow.state.profileDraft).toMatchObject({
		name: 'Back office',
		address: '192.168.1.60',
		port: 9100,
	});
});
it('shows empty results when nothing is found', async () => {
	await scan([]);
	expect(flow.state.phase).toBe('results');
	expect(flow.state.found).toEqual([]);
	expect(printerService.testPrint).not.toHaveBeenCalled();
});
it('pre-selects unsure raw printers and handles nothing coming out', async () => {
	const raw: DiscoveredPrinter = {
		...epson,
		identity: {
			vendor: 'generic',
			ports: [],
			lane: { port: 9100, protocol: 'raw', encrypted: false },
		},
	};
	await scan([raw]);
	expect(classifyPrinter(raw)).toBe('unsure');
	expect(flow.state.selected?.address).toBe(raw.address);
	await act(async () => {
		await flow.testPrint();
	});
	expect(flow.state.phase).toBe('asking');
	await act(async () => {
		await flow.answer('none');
	});
	expect(flow.state.phase).toBe('trouble');
	expect(flow.state.failure).toBeUndefined();
});

it('lists network and USB together without auto-testing', async () => {
	enumerateUsb.mockResolvedValue([usb]);
	await scan([epson]);
	expect(flow.state.phase).toBe('results');
	expect(flow.state.found.map((p) => p.source).sort()).toEqual(['network', 'usb']);
	expect(printerService.testPrint).not.toHaveBeenCalled();
});
it('pre-selects a sole USB device using its model width and native hint', async () => {
	enumerateUsb.mockResolvedValue([usb]);
	await scan([]);
	expect(flow.state.phase).toBe('results');
	await act(async () => {
		await flow.testPrint();
	});
	expect(flow.state.phase).toBe('asking');
	expect(printerService.testPrint).toHaveBeenCalledWith(
		expect.objectContaining({
			connectionType: 'usb',
			address: 'usb:1208:3605:1:2',
			columns: 48,
			nativeInterfaceType: 'USB',
			vendor: 'epson',
		}),
		{ openDrawer: false }
	);
});
it.each([
	['bluetooth', 'serial:/dev/cu.Printer'],
	['system', 'winspool:Receipt'],
] as const)('pre-selects a sole %s printer by its device key', async (connectionType, address) => {
	jest.mocked(isWindowsPlatform).mockReturnValue(connectionType === 'system');
	const device = { id: address, name: 'Paired printer', address, connectionType };
	(connectionType === 'system' ? enumerateUsb : enumerateSerial).mockResolvedValue([device]);
	await scan([]);
	expect(flow.state.phase).toBe('results');
	expect(flow.state.selected?.source).toBe(connectionType);
	await act(async () => {
		await flow.testPrint();
	});
	expect(flow.state.phase).toBe('asking');
	if (connectionType === 'system') expect(enumerateSerial).not.toHaveBeenCalled();
	expect(printerService.testPrint).toHaveBeenCalledWith(
		expect.objectContaining({ connectionType, address, columns: 42 }),
		{ openDrawer: false }
	);
});
it.each(['usb', 'serial'])('keeps other results when %s enumeration fails', async (source) => {
	(source === 'usb' ? enumerateUsb : enumerateSerial).mockRejectedValueOnce(
		new Error('Unavailable')
	);
	await scan([epson, { ...epson, id: 'second', address: '192.168.1.11' }]);
	expect(flow.state.phase).toBe('results');
	expect(flow.state.found).toHaveLength(2);
	expect(printerService.testPrint).not.toHaveBeenCalled();
});

it('only scans the network on web without opening device pickers', async () => {
	await scan([], 'web');
	expect(flow.state.phase).toBe('results');
	expect(enumerateUsb).not.toHaveBeenCalled();
	expect(enumerateSerial).not.toHaveBeenCalled();
});
it('adopts a new web USB row after intervening discovery updates as the selected card', async () => {
	await scan([], 'web');
	await act(async () => flow.startUsbPicker());
	// A sweep update before the chooser resolves must not consume the pending picker.
	act(() => publishPrinters([{ ...epson, identity: undefined }]));
	expect(printerService.testPrint).not.toHaveBeenCalled();
	const device = { ...usb, address: 'webusb:device', vendor: 'generic' as const };
	await act(async () => publishPrinters([device]));
	expect(flow.state.phase).toBe('results');
	expect(flow.state.found.map((p) => p.address)).toContain('webusb:device');
	expect(flow.state.selected?.address).toBe('webusb:device');
	expect(classifyPrinter(device, 'web')).toBe('ready');
	await act(async () => {
		await flow.testPrint();
	});
	expect(flow.state.phase).toBe('asking');
	expect(printerService.testPrint).toHaveBeenCalledTimes(1);
	expect(printerService.testPrint).toHaveBeenCalledWith(
		expect.objectContaining({ address: 'webusb:device', connectionType: 'usb', vendor: 'epson' }),
		{ openDrawer: false }
	);
});
it.each([9100, 8123])('resolves an Epson web draft port from %s', async (port) => {
	await scan(
		[
			{
				...epson,
				identity: {
					...epson.identity!,
					lane: {
						port,
						protocol: 'epos-print',
						encrypted: false,
					},
				},
			},
		],
		'web'
	);
	expect(flow.state.profileDraft).toMatchObject({
		vendor: 'epson',
		language: 'esc-pos',
		port: port === 9100 ? 8008 : 8123,
	});
});

describe('trouble reason', () => {
	const identity = { vendor: 'epson' as const, lane: null, ports: [] };

	it('reads Secure Printing off the identity before anything else', () => {
		expect(
			troubleReasonFor({ source: 'network', identity: { ...identity, securePrinting: true } })
		).toBe('secure');
	});

	it('reads a held queue off a 503 on any probed port', () => {
		expect(
			troubleReasonFor({
				source: 'network',
				identity: {
					...identity,
					ports: [{ port: 443, state: 'open', protocol: 'epos-print', httpStatus: 503 }],
				},
			})
		).toBe('held');
	});

	it.each([
		['LIBUSB_ERROR_ACCESS', 'permission'],
		['NotAllowedError: user denied', 'permission'],
		['The printer is not responding', 'unresponsive'],
		['Connection timed out', 'unresponsive'],
		['Database unavailable', 'lane'],
	])('reads %s as %s', (failure, reason) => {
		expect(troubleReasonFor({ source: 'network', identity }, failure)).toBe(reason);
	});

	it.each([
		[
			"Could not connect to Epson printer at https://192.168.1.50:8043/cgi-bin/epos/service.cgi. The printer did not respond on Epson's HTTPS ePOS port. 1. Check the IP address and ensure ePOS is enabled. 2. HTTPS requires an SSL certificate on the printer — generate a self-signed certificate in the printer's web configuration, then visit https://192.168.1.50:8043 in this browser and accept the certificate warning. 3. If the printer only supports HTTP, set the port to 8008 and use Chrome or Edge with local network access permission.",
			'lane',
		],
		[
			"Could not connect to Epson printer at http://192.168.1.50:8008/cgi-bin/epos/service.cgi. The printer did not respond on Epson's HTTP ePOS port, or the browser blocked the request. 1. Check the IP address and ensure ePOS is enabled. 2. If your browser asked for permission to access devices on your local network, choose Allow and try again. 3. Plain-HTTP printing from a secure (HTTPS) page requires Chrome or Edge 142 or newer — other browsers block it. Otherwise, enable HTTPS on the printer instead.",
			'lane',
		],
		[
			'Could not connect to Epson printer at http://192.168.1.50:8008/cgi-bin/epos/service.cgi. The printer did not answer at http://192.168.1.50:8008/cgi-bin/epos/service.cgi before the request timed out. 1. Check that the printer is powered on and reachable at 192.168.1.50. 2. Confirm the IP address and port, and ensure ePOS is enabled.',
			'unresponsive',
		],
	])('does not read a web connection failure as a permission (#3370) — %s', (failure, reason) => {
		expect(troubleReasonFor({ source: 'network', identity }, failure)).toBe(reason);
	});

	it('sends a printer the phone has not paired to the Bluetooth settings line', () => {
		expect(
			troubleReasonFor(
				{ source: 'bluetooth', identity: undefined },
				'Bluetooth printer is not paired with this phone. Pair it in Bluetooth settings, then scan again.'
			)
		).toBe('unpaired');
	});

	it('only blames pairing on a Bluetooth printer', () => {
		expect(troubleReasonFor({ source: 'bluetooth', identity: undefined }, 'bt-none-found')).toBe(
			'pairing'
		);
		expect(troubleReasonFor({ source: 'network', identity }, 'bt-none-found')).toBe('lane');
	});

	it('goes straight to trouble when the printer says it is out of paper', async () => {
		await scan([epson]);
		printerService.testPrint.mockResolvedValueOnce({ status: paperOutStatus });
		await act(async () => {
			await flow.testPrint();
		});
		expect(flow.state.phase).toBe('trouble');
		expect(flow.state.troubleReason).toBe('paper');
		expect(flow.state.lastStatus).toEqual(paperOutStatus);
	});

	it('still asks the cashier when the printer says nothing is wrong', async () => {
		await scan([epson]);
		printerService.testPrint.mockResolvedValueOnce({ status: okStatus });
		await act(async () => {
			await flow.testPrint();
		});
		expect(flow.state.phase).toBe('asking');
		expect(flow.state.troubleReason).toBeUndefined();
	});

	it('stores the reason when the flow enters trouble', async () => {
		await scan([epson]);
		printerService.testPrint.mockRejectedValueOnce(new Error('The printer is not responding'));
		await act(async () => {
			await flow.testPrint();
		});
		expect(flow.state.phase).toBe('trouble');
		expect(flow.state.troubleReason).toBe('unresponsive');
	});
});

describe('native', () => {
	const bluetooth: DiscoveredPrinter = {
		id: 'bt',
		name: 'Receipt printer',
		address: 'BT:00:11:22:33:44:55',
		connectionType: 'bluetooth',
		vendor: 'epson',
	};

	it('lists an SDK Bluetooth printer as ready and prints on it', async () => {
		await scan([bluetooth], 'native');
		expect(classifyPrinter(bluetooth, 'native')).toBe('ready');
		expect(flow.state.phase).toBe('results');
		expect(flow.state.selected?.address).toBe(bluetooth.address);
		expect(enumerateUsb).not.toHaveBeenCalled();
		await act(async () => {
			await flow.testPrint();
		});
		expect(flow.state.phase).toBe('asking');
		expect(printerService.testPrint).toHaveBeenCalledWith(
			expect.objectContaining({
				address: bluetooth.address,
				connectionType: 'bluetooth',
				vendor: 'epson',
			}),
			{ openDrawer: false }
		);
	});

	it('lists a Star LAN printer from the SDK scan as ready on native only', () => {
		// The SDK identifier is not a host, so a stale identity from probing it proves nothing.
		const starLan: DiscoveredPrinter = {
			id: 'star-001162425C79',
			name: 'TSP100IV',
			address: '001162425C79',
			connectionType: 'network',
			port: 9100,
			vendor: 'star',
			nativeInterfaceType: 'Lan',
			identity: { vendor: null, lane: null, ports: [], notReceiptPrinter: true },
		};
		expect(classifyPrinter(starLan, 'native')).toBe('ready');
		expect(classifyPrinter({ ...starLan, identity: undefined }, 'native')).toBe('ready');
		expect(classifyPrinter(starLan, 'web')).toBe('notprinter');
		expect(classifyPrinter(starLan, 'electron')).toBe('notprinter');
		expect(classifyPrinter({ ...starLan, identity: undefined }, 'web')).not.toBe('ready');
	});

	it('keeps a paired Bluetooth Classic printer on plain ESC/POS at 58 mm', async () => {
		const spp: DiscoveredPrinter = {
			id: 'spp-AA:BB:CC:DD:EE:FF',
			name: 'BlueTooth Printer',
			address: 'spp:AA:BB:CC:DD:EE:FF',
			connectionType: 'bluetooth',
			vendor: 'generic',
		};
		await scan([spp], 'native');
		expect(classifyPrinter(spp, 'native')).toBe('ready');
		expect(flow.state.profileDraft).toMatchObject({
			address: spp.address,
			vendor: 'generic',
			columns: 32,
		});
		expect(flow.state.columnsKnown).toBe(false);
	});

	it('prints to the Secure Printing target when the printer folded one on', async () => {
		await scan(
			[
				{
					...epson,
					secureTarget: 'TCPS:192.168.1.10',
					identity: { ...epson.identity!, securePrinting: true },
				},
			],
			'native'
		);
		expect(flow.state.profileDraft).toMatchObject({
			address: 'TCPS:192.168.1.10',
			vendor: 'epson',
		});
		expect(mockResolveColumns).toHaveBeenCalledWith(
			expect.objectContaining({ address: 'TCPS:192.168.1.10', connectionType: 'network' })
		);
	});

	it('keeps the printer address when Secure Printing has no folded target', async () => {
		await scan([{ ...epson, identity: { ...epson.identity!, securePrinting: true } }], 'native');
		expect(flow.state.profileDraft.address).toBe(epson.address);
	});

	it('holds the width pending until the printer answers with its paper width', async () => {
		let answer!: (value: { columns: number; source: 'printer' }) => void;
		mockResolveColumns.mockReturnValueOnce(
			new Promise((resolve) => {
				answer = resolve;
			})
		);
		await scan([bluetooth], 'native');
		expect(flow.state.columnsPending).toBe(true);
		expect(mockResolveColumns).toHaveBeenCalledWith({
			address: bluetooth.address,
			connectionType: 'bluetooth',
			vendor: 'epson',
			name: bluetooth.name,
		});
		await act(async () => {
			answer({ columns: 32, source: 'printer' });
		});
		expect(flow.state).toMatchObject({
			columnsPending: false,
			columnsKnown: true,
			profileDraft: expect.objectContaining({ columns: 32 }),
		});
	});

	it('falls back to the width toggle when the query never answers', async () => {
		mockResolveColumns.mockReturnValueOnce(new Promise(() => {}));
		jest.useFakeTimers();
		await scan([bluetooth], 'native');
		expect(flow.state.columnsPending).toBe(true);
		await act(async () => {
			jest.advanceTimersByTime(4000);
		});
		jest.useRealTimers();
		expect(flow.state).toMatchObject({ columnsPending: false, columnsKnown: false });
	});
});

it('asks an Electron USB printer its model when the product string is generic', async () => {
	mockQueryUsbModel.mockResolvedValueOnce('TM-m30III');
	enumerateUsb.mockResolvedValue([{ ...usb, name: 'USB Printer' }]);
	await scan([]);
	expect(flow.state.selected?.address).toBe(usb.address);
	await act(async () => {
		await Promise.resolve();
	});
	expect(mockQueryUsbModel).toHaveBeenCalledWith(usb.address);
	expect(flow.state.columnsKnown).toBe(true);
	expect(flow.state.columns).toBe(48);
});
