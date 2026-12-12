import * as React from 'react';

import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { savePrinterProfile } from '@wcpos/query';

import { PrinterSetupDialog } from './printer-setup-dialog';
import { PRINTER_TEXT_WIDTHS } from '../options';
import { createTestT } from '../../../../../../jest/translate';

jest.mock('react-native', () => ({
	useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
	Linking: { sendIntent: jest.fn(async () => undefined) },
	Platform: { OS: 'ios' },
	Pressable: 'Pressable',
	View: 'View',
	ScrollView: 'ScrollView',
}));
jest.mock('@wcpos/components/button', () => ({ Button: 'Button' }));
// The status rows' spinner is the system Loader now, not the bare ActivityIndicator.
jest.mock('@wcpos/components/loader', () => ({ Loader: 'Spinner' }));
jest.mock('@wcpos/components/text', () => ({ Text: 'Text' }));
jest.mock('@wcpos/components/badge', () => ({ Badge: 'Badge' }));
jest.mock('@wcpos/components/icon', () => ({ Icon: 'Icon' }));
jest.mock('@wcpos/components/docs-link', () => ({ DocsLink: 'DocsLink' }));
jest.mock('../copy-setup-report', () => ({ CopySetupReport: 'CopySetupReport' }));
jest.mock('@wcpos/components/vstack', () => ({ VStack: 'Stack' }));
jest.mock('@wcpos/components/form', () => ({
	Form: 'Form',
	FormField: () => null,
	SavedMark: () => null,
}));
jest.mock('@wcpos/components/select', () => ({ OptionSelect: 'Select' }));
jest.mock('@wcpos/components/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
jest.mock('@wcpos/components/collapsible', () => ({
	Collapsible: 'Collapsible',
	CollapsibleTrigger: 'Trigger',
	CollapsibleContent: 'Options',
}));
jest.mock('../dialog/connection/web-vendor-segmented', () => ({ WebVendorSegmented: () => null }));
jest.mock('../dialog/printer-rows', () => ({ PrinterToggleRows: () => null }));
jest.mock('../dialog/test-print-error', () => ({ TestPrintError: () => null }));
jest.mock('@wcpos/query', () => ({
	savePrinterProfile: jest.fn().mockResolvedValue({ id: 'saved', created: true }),
}));
jest.mock('../../../../../contexts/app-state', () => ({
	useStoreSession: () => ({ storeDB: {} }),
}));
jest.mock('../../../../../contexts/translations', () => ({ useT: () => createTestT() }));
let mockWebScanning = false;
let mockHideNetwork = false;
const mockConnectUsb = jest.fn();
const mockStopScan = jest.fn();
const mockTestPrint = jest.fn(async () => ({ status: null }));
const mockUsbPrinters: { id: string; name: string; address: string; connectionType: 'usb' }[] = [];
const mockExtraPrinters: Record<string, unknown>[] = [];
jest.mock('@wcpos/printer', () => ({
	resolveNativePrinterColumns: async () => ({ columns: 48, source: 'printer' }),
	describeStatus: jest.requireActual('@wcpos/printer/transport/escpos-status').describeStatus,
	isWebUsbSupported: () => true,
	isWebBluetoothSupported: () => true,
	PrinterService: class {
		testPrint = mockTestPrint;
		async dispose() {}
	},
	usePrinterDiscovery: function useDiscovery() {
		const [ble, setBle] = React.useState<
			{ id: string; name: string; address: string; connectionType: 'bluetooth' }[]
		>([]);
		const [isBluetoothScanning, setScanning] = React.useState(false);
		return {
			isBluetoothScanning: mockWebScanning ? undefined : isBluetoothScanning,
			connectUsbDevice: mockConnectUsb,
			scanProgress: { tested: 3, total: 20 },
			connectBluetoothDevice: () => setScanning(true),
			bluetoothCandidates: [{ id: 'ble', name: 'TM-P20' }],
			selectBluetoothCandidate: () => {
				setBle([
					{ id: 'ble', name: 'TM-P20', address: 'webbluetooth:ble', connectionType: 'bluetooth' },
				]);
				setScanning(false);
			},
			printers: [
				...mockUsbPrinters,
				...mockExtraPrinters,
				...ble,
				...(mockHideNetwork
					? []
					: [
							{
								id: 'epson',
								name: 'Counter',
								address: '192.168.1.10',
								connectionType: 'network',
								identity: {
									vendor: 'epson',
									columns: 48,
									lane: { port: 443, protocol: 'epos-print' },
									ports: [],
								},
							},
						]),
			],
			isScanning: mockWebScanning,
			error: null,
			startScan: async () => {},
			stopScan: mockStopScan,
		};
	},
	identifyModel: jest.requireActual('@wcpos/printer/discovery/identify-models').identifyModel,
	canPrintLane: () => true,
	queryUsbPrinterModel: async () => null,
	createIdentifyProbes: () => ({}),
	isPrinterConnectionError: () => false,
	isStarLanSdkProfile: jest.requireActual('@wcpos/printer/transport/star-lan-sdk')
		.isStarLanSdkProfile,
}));
it('pre-selects the sole printer, prints on the button, then asks with three answers', async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
	});
	expect(mockTestPrint).not.toHaveBeenCalled();
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_print_test' }).props.onPress();
	});
	const t = createTestT();
	for (const key of ['setup_ok', 'setup_short', 'setup_nothing']) {
		const button = renderer.root.findByProps({ testID: `printer-setup-${key}` });
		expect(button.props.disabled).toBe(false);
		expect(button.props.children).toBe(t(`settings.${key}`));
	}
	expect(renderer.root.findByProps({ testID: 'printer-setup-footer' }).props.children).toBe(
		'Test page 1 · 48 characters per line'
	);
	act(() => renderer.unmount());
});

it('chooses the paper width with one segmented control', async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	// A sole USB printer that never says its width: the cashier picks the paper.
	mockHideNetwork = true;
	mockUsbPrinters.push({ id: 'usb', name: 'USB', address: 'usb:1:2:3:4', connectionType: 'usb' });
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
	});
	mockHideNetwork = false;
	mockUsbPrinters.length = 0;
	const paper = () => renderer.root.findByType('SegmentedControl' as React.ElementType);
	expect(paper().props.segments.map((s: { testID: string }) => s.testID)).toEqual([
		'printer-setup-setup_paper_32',
		'printer-setup-setup_paper_48',
	]);
	expect(paper().props.segments.every((s: { disabled: boolean }) => !s.disabled)).toBe(true);
	await act(async () => paper().props.onValueChange('32'));
	expect(paper().props.value).toBe('32');
	await act(async () => paper().props.onValueChange('48'));
	expect(paper().props.value).toBe('48');
	act(() => renderer.unmount());
});

it('asks the width with the shared printer text widths after a short test page', async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
	});
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_print_test' }).props.onPress();
	});
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_short' }).props.onPress();
	});
	const widths = renderer.root
		.findAllByType('Button' as React.ElementType)
		.map((node) => String(node.props.testID))
		.filter((testID) => testID.startsWith('printer-setup-setup_width_'))
		.map((testID) => Number(testID.replace('printer-setup-setup_width_', '')));
	expect(widths).toEqual([...PRINTER_TEXT_WIDTHS]);
	act(() => renderer.unmount());
});

it('shows source labels on result cards', async () => {
	mockUsbPrinters.push({
		id: 'usb',
		name: 'USB printer',
		address: 'usb:1:2:3:4',
		connectionType: 'usb',
	});
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
	});
	for (const [address, label] of [
		['192.168.1.10', 'Wi-Fi'],
		['usb:1:2:3:4', 'USB'],
	]) {
		const card = renderer.root.findByProps({ testID: `printer-setup-result-${address}` });
		// The source tag is a muted Badge beside the address line.
		expect(card.findAllByType('Badge' as React.ElementType).map((n) => n.props.children)).toContain(
			label
		);
	}
	act(() => renderer.unmount());
	mockUsbPrinters.length = 0;
});

it('keeps the Bluetooth button in view and selects the device the chooser resolves', async () => {
	// Two printable candidates: the results screen stays up, with the Bluetooth button beside the cards.
	mockUsbPrinters.push({
		id: 'usb',
		name: 'USB printer',
		address: 'usb:1:2:3:4',
		connectionType: 'usb',
	});
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
	});
	mockTestPrint.mockClear();
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_add_ble' }).props.onPress();
	});
	await act(async () => {
		renderer.root.findByProps({ testID: 'electron-bt-device-ble' }).props.onPress();
	});
	expect(mockTestPrint).not.toHaveBeenCalled();
	renderer.root.findByProps({ testID: 'printer-setup-result-webbluetooth:ble' });
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_print_test' }).props.onPress();
	});
	expect(mockTestPrint).toHaveBeenCalledTimes(1);
	expect(mockTestPrint).toHaveBeenCalledWith(
		expect.objectContaining({
			address: 'webbluetooth:ble',
			connectionType: 'bluetooth',
			columns: 32,
		}),
		{ openDrawer: false }
	);
	expect(renderer.root.findByProps({ testID: 'printer-setup-footer' }).props.children).toBe(
		'Test page 1 · 32 characters per line'
	);
	act(() => renderer.unmount());
	mockUsbPrinters.length = 0;
});

it('offers gesture-only web pickers beside the web scanning status and sweep progress', async () => {
	mockWebScanning = true;
	mockConnectUsb.mockClear();
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(
			<PrinterSetupDialog platform="web" open onOpenChange={jest.fn()} onSave={jest.fn()} />
		);
	});
	expect(mockConnectUsb).not.toHaveBeenCalled();
	const texts = renderer.root
		.findAllByType('Text' as React.ElementType)
		.map((n) => n.props.children);
	expect(texts).toContain('Looking for printers…');
	expect(texts).toContain('Wi-Fi · 3 of 20 addresses');
	for (const key of ['setup_add_usb', 'setup_add_ble']) {
		expect(renderer.root.findByProps({ testID: `printer-setup-${key}` }).props.disabled).toBe(
			false
		);
	}
	act(() => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_add_usb' }).props.onPress();
		// Assert before yielding: deferring the picker loses the browser click gesture.
		expect(mockConnectUsb).toHaveBeenCalledTimes(1);
	});
	expect(renderer.root.findAllByProps({ testID: 'electron-bt-device-ble' })).toHaveLength(0);
	expect(texts).not.toContain(createTestT()('settings.web_printer_limitation'));
	act(() => renderer.unmount());
	mockWebScanning = false;
});

it('stops the scan when the cashier already knows the address', async () => {
	mockWebScanning = true;
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(
			<PrinterSetupDialog platform="web" open onOpenChange={jest.fn()} onSave={jest.fn()} />
		);
	});
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_enter_address' }).props.onPress();
	});
	expect(mockStopScan).toHaveBeenCalled();
	// The results screen is up (Scan again is offered) with the address form in view.
	renderer.root.findByProps({ testID: 'printer-setup-setup_scan_again' });
	renderer.root.findByProps({ testID: 'printer-setup-address-form' });
	act(() => renderer.unmount());
	mockWebScanning = false;
});

it('offers Stop while scanning and stops discovery on tap', async () => {
	mockWebScanning = true;
	mockStopScan.mockClear();
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(
			<PrinterSetupDialog platform="web" open onOpenChange={jest.fn()} onSave={jest.fn()} />
		);
	});
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-stop' }).props.onPress();
	});
	expect(mockStopScan).toHaveBeenCalled();
	expect(renderer.root.findAllByProps({ testID: 'printer-setup-stop' })).toHaveLength(0);
	act(() => renderer.unmount());
	mockWebScanning = false;
});

it('scans with the SDKs on native, without picker buttons', async () => {
	mockWebScanning = true;
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(
			<PrinterSetupDialog platform="native" open onOpenChange={jest.fn()} onSave={jest.fn()} />
		);
	});
	expect(
		renderer.root.findAllByType('Text' as React.ElementType).map((n) => n.props.children)
	).toContain('Wi-Fi, Bluetooth and USB (Epson and Star)');
	for (const key of ['setup_add_usb', 'setup_add_ble']) {
		expect(renderer.root.findAllByProps({ testID: `printer-setup-${key}` })).toHaveLength(0);
	}
	act(() => renderer.unmount());
	mockWebScanning = false;
});

it('offers the receipt language under More options for ESC/POS and hides it for Star', async () => {
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	let renderer!: ReactTestRenderer;
	await act(async () => {
		renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
	});
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_more_options' }).props.onPress();
	});
	// The sole result is an Epson, so the draft is ESC/POS and the code page applies.
	expect(renderer.root.findAllByProps({ name: 'codePage' })).toHaveLength(1);
	act(() => renderer.unmount());

	// Star Line has its own character tables; the ESC/POS code page would do nothing there.
	mockExtraPrinters.push({
		id: 'star',
		name: 'Star counter',
		address: '192.168.1.11',
		connectionType: 'network',
		identity: { vendor: 'star', columns: 48, lane: { port: 9100, protocol: 'raw' }, ports: [] },
	});
	await act(async () => {
		renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
	});
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-result-192.168.1.11' }).props.onPress();
	});
	await act(async () => {
		renderer.root.findByProps({ testID: 'printer-setup-setup_more_options' }).props.onPress();
	});
	expect(renderer.root.findAllByProps({ name: 'codePage' })).toHaveLength(0);
	act(() => renderer.unmount());
	mockExtraPrinters.length = 0;
});

it('saves a generic native BLE printer after the cashier confirms the test page', async () => {
	mockHideNetwork = true;
	jest.mocked(savePrinterProfile).mockClear();
	mockExtraPrinters.push({
		id: 'ble-1',
		name: 'BLE printer',
		address: 'ble:ABC',
		connectionType: 'bluetooth',
		vendor: 'generic',
	});
	let renderer!: ReactTestRenderer;
	try {
		await act(async () => {
			renderer = create(
				<PrinterSetupDialog open platform="native" onOpenChange={jest.fn()} onSave={jest.fn()} />
			);
		});
		for (const action of ['setup_print_test', 'setup_ok']) {
			await act(async () => {
				renderer.root.findByProps({ testID: `printer-setup-${action}` }).props.onPress();
			});
		}
		expect(savePrinterProfile).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				vendor: 'generic',
				address: 'ble:ABC',
			}),
			{ reuseByAddress: true }
		);
	} finally {
		act(() => renderer.unmount());
		mockExtraPrinters.length = 0;
		mockHideNetwork = false;
	}
});

describe('use it anyway', () => {
	// An office-printer label and a no-connection label are guesses the cashier may overrule.
	const office = {
		id: 'office',
		name: 'Back office',
		address: '192.168.1.60',
		connectionType: 'network',
		port: 9100,
		vendor: 'star',
		identity: { vendor: null, lane: null, ports: [], notReceiptPrinter: true },
	};
	const silent = {
		id: 'silent',
		name: 'Silent',
		address: '192.168.1.61',
		connectionType: 'network',
		port: 9100,
		identity: { vendor: null, lane: null, ports: [] },
	};
	beforeEach(() => {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		mockExtraPrinters.push(office, silent);
	});
	afterEach(() => {
		mockExtraPrinters.length = 0;
	});

	it('offers "Use it anyway" on office-printer and no-connection rows only', async () => {
		let renderer!: ReactTestRenderer;
		await act(async () => {
			renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
		});
		for (const address of ['192.168.1.60', '192.168.1.61']) {
			const button = renderer.root.findByProps({ testID: `printer-setup-use-anyway-${address}` });
			expect(button.props.children).toBe(createTestT()('settings.setup_use_anyway'));
			// The row keeps its badge and stays disabled; the button sits beside it.
			const [row] = renderer.root.findAllByProps({ testID: `printer-setup-result-${address}` });
			expect(row?.props.disabled).toBe(true);
		}
		// The ready Epson at .10 has nothing to overrule.
		expect(
			renderer.root.findAllByProps({ testID: 'printer-setup-use-anyway-192.168.1.10' })
		).toHaveLength(0);
		act(() => renderer.unmount());
	});

	it('saves an office printer the cashier used anyway after the test page', async () => {
		jest.mocked(savePrinterProfile).mockClear();
		mockTestPrint.mockClear();
		let renderer!: ReactTestRenderer;
		await act(async () => {
			renderer = create(<PrinterSetupDialog open onOpenChange={jest.fn()} onSave={jest.fn()} />);
		});
		await act(async () => {
			renderer.root
				.findByProps({ testID: 'printer-setup-use-anyway-192.168.1.60' })
				.props.onPress();
		});
		// Choosing it is not printing: the test page stays the cashier's tap.
		expect(mockTestPrint).not.toHaveBeenCalled();
		for (const action of ['setup_print_test', 'setup_ok']) {
			await act(async () => {
				renderer.root.findByProps({ testID: `printer-setup-${action}` }).props.onPress();
			});
		}
		expect(mockTestPrint).toHaveBeenCalledWith(
			expect.objectContaining({ address: '192.168.1.60', vendor: 'star', port: 9100 }),
			{ openDrawer: false }
		);
		expect(savePrinterProfile).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ address: '192.168.1.60', vendor: 'star', port: 9100 }),
			{ reuseByAddress: true }
		);
		act(() => renderer.unmount());
	});
});
