import * as React from 'react';

import { standardSchemaResolver } from '@hookform/resolvers/standard-schema';
import { useForm, useWatch } from 'react-hook-form';

import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import { Toast } from '@wcpos/components/toast';
import {
	canPrintLane,
	createIdentifyProbes,
	identifyPrinter,
	isPrinterConnectionError,
	PrinterService,
	canOpenDrawer as profileCanOpenDrawer,
} from '@wcpos/printer';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';
import type { ConnectionDiagnostics, PrinterProfile, PrinterServiceOptions } from '@wcpos/printer';
import { savePrinterProfile } from '@wcpos/query';

import { useRecordAutosave } from '../../../components/use-record-autosave';
import { logTestPrintFailure } from '../../../hooks/use-print/print-failure';
import { useUserCapabilities } from '../../../hooks/use-user-capabilities';
import { buildPrinterProfileFields, type PrinterDialogPrefill } from '../profile-config';
import { useStoreSession } from '../../../../../contexts/app-state';
import { useT } from '../../../../../contexts/translations';
import { laneAcknowledgesPrint } from '../../printing/utils';

import type * as z from 'zod';
import type { PrinterFormValues } from '../schema';

const printerLogger = getLogger(['wcpos', 'printer', 'dialog']);

export interface VendorDefaults {
	language: PrinterFormValues['language'];
	port: number;
}

/** A failed test print — message always present, diagnostics when the transport provides them. */
export interface TestPrintFailure {
	message: string;
	diagnostics: ConnectionDiagnostics | null;
}

function toTestPrintFailure(err: unknown): TestPrintFailure {
	return {
		message: getErrorMessage(err),
		diagnostics: isPrinterConnectionError(err) ? err.diagnostics : null,
	};
}

type PrinterFormSchema = z.ZodType<PrinterFormValues, any>;
type PrinterConnectionType = PrinterProfile['connectionType'] | PrinterFormValues['connectionType'];

function normalizeConnectionType(
	connectionType: PrinterConnectionType | undefined,
	fallback: PrinterFormValues['connectionType']
): PrinterFormValues['connectionType'] {
	return connectionType === 'network' || connectionType === 'bluetooth' || connectionType === 'usb'
		? connectionType
		: fallback;
}

function normalizeVendor(
	vendor: PrinterProfile['vendor'] | PrinterFormValues['vendor'] | undefined,
	fallback: PrinterFormValues['vendor']
): PrinterFormValues['vendor'] {
	if (vendor !== 'epson' && vendor !== 'star' && vendor !== 'generic') {
		return fallback;
	}
	if (vendor === 'generic' && fallback !== 'generic') {
		return fallback;
	}
	return vendor;
}

interface UsePrinterDialogFormArgs {
	open: boolean;
	schema: PrinterFormSchema;
	defaultValues: PrinterFormValues;
	/** Per-platform: derive language/port (and anything else) from the chosen vendor. */
	deriveVendorDefaults: (vendor: PrinterFormValues['vendor']) => VendorDefaults;
	printer?: PrinterProfile;
	prefill?: PrinterDialogPrefill;
	cloudEnqueueFactory?: PrinterServiceOptions['cloudEnqueueFactory'];
	printerCount: number;
	onClose: () => void;
}

export function usePrinterDialogForm({
	open,
	schema,
	defaultValues,
	deriveVendorDefaults,
	printer,
	prefill,
	cloudEnqueueFactory,
	printerCount,
	onClose,
}: UsePrinterDialogFormArgs) {
	const t = useT();
	const { storeDB } = useStoreSession();
	// A test print opens no drawer for a registry cashier without open_woocommerce_pos_drawer (#4094).
	const { caps, registry } = useUserCapabilities();
	const drawerDenied = registry && !caps.canOpenDrawer;
	const printerService = React.useMemo(() => new PrinterService(), []);

	const [testLoading, setTestLoading] = React.useState(false);
	const [drawerLoading, setDrawerLoading] = React.useState(false);
	const [testError, setTestError] = React.useState<TestPrintFailure | null>(null);
	const [probing, setProbing] = React.useState(false);
	const [detectedVendor, setDetectedVendor] = React.useState<string | null>(null);
	// What the probe wrote, so the Language and Paper rows read "detected" while they still hold it.
	const [detectedLanguage, setDetectedLanguage] = React.useState<
		PrinterFormValues['language'] | null
	>(null);
	const [detectedColumns, setDetectedColumns] = React.useState<number | null>(null);
	// Bumped on every detection, so a row the cashier changed links again on a new scan.
	const [detectionId, setDetectionId] = React.useState(0);

	const manualVendorRef = React.useRef(false);
	// #18: the vendor's default port may only overwrite a configured one when the vendor is known
	// for certain — the cashier picked it, or a probe answered. A guess off the name never does.
	const vendorConfirmedRef = React.useRef(false);
	const probeRequestIdRef = React.useRef(0);

	const form = useForm<PrinterFormValues>({
		resolver: standardSchemaResolver(schema),
		defaultValues,
	});

	// The watches are declared BEFORE every effect below on purpose. On native,
	// react-hook-form subscribes useWatch in a passive effect (useLayoutEffect only on
	// web), and effects run in declaration order — a watch declared after the
	// open/prefill effect would miss the `form.reset(next)` it publishes and keep its
	// mount-time value until the next edit. The old `form.watch()` read live values
	// every render and did not have this ordering hazard.
	const vendor = useWatch({ control: form.control, name: 'vendor' });
	const address = useWatch({ control: form.control, name: 'address' });
	const connectionType = useWatch({ control: form.control, name: 'connectionType' });
	const cloudPrinterId = useWatch({ control: form.control, name: 'cloudPrinterId' });
	const cloudProvider = useWatch({ control: form.control, name: 'cloudProvider' });

	const prevVendorRef = React.useRef(form.getValues('vendor'));

	React.useEffect(() => {
		printerService.setCloudEnqueueFactory(cloudEnqueueFactory);
	}, [printerService, cloudEnqueueFactory]);

	React.useEffect(() => {
		return () => {
			void printerService.dispose();
		};
	}, [printerService]);

	// Reset on open — edit / prefill / fresh.
	React.useEffect(() => {
		if (!open) return;
		if (printer) {
			const resolvedVendor = normalizeVendor(printer.vendor, defaultValues.vendor);
			const next: PrinterFormValues = {
				name: printer.name,
				connectionType: normalizeConnectionType(
					printer.connectionType,
					defaultValues.connectionType
				),
				vendor: resolvedVendor,
				address: printer.address ?? '',
				port: printer.port ?? 9100,
				language: printer.language ?? 'esc-pos',
				codePage: printer.codePage ?? 'auto',
				columns: printer.columns ?? 42,
				emitEscPrintMode: printer.emitEscPrintMode ?? true,
				fullReceiptRaster: printer.fullReceiptRaster ?? false,
				autoCut: printer.autoCut ?? true,
				autoOpenDrawer: printer.autoOpenDrawer ?? false,
				drawerConnector: printer.drawerConnector ?? 'pin2',
				isDefault: printer.isDefault ?? false,
				nativeInterfaceType: printer.nativeInterfaceType,
				cloudPrinterId: printer.cloudPrinterId ?? '',
				cloudProvider: printer.cloudProvider,
			};
			prevVendorRef.current = next.vendor;
			form.reset(next);
		} else if (prefill) {
			const resolvedVendor = normalizeVendor(prefill.vendor, defaultValues.vendor);
			const vendorDefaults = deriveVendorDefaults(resolvedVendor);
			const next: PrinterFormValues = {
				...defaultValues,
				name: prefill.name || defaultValues.name,
				connectionType: normalizeConnectionType(
					prefill.connectionType,
					defaultValues.connectionType
				),
				vendor: resolvedVendor,
				address: prefill.address || '',
				port: prefill.port ?? vendorDefaults.port,
				language: vendorDefaults.language,
				nativeInterfaceType: prefill.nativeInterfaceType,
				cloudPrinterId: prefill.cloudPrinterId ?? '',
				cloudProvider: prefill.cloudProvider,
			};
			prevVendorRef.current = next.vendor;
			form.reset(next);
		} else {
			const autoName =
				printerCount > 0
					? `${t('settings.receipt_printer')} ${printerCount + 1}`
					: t('settings.receipt_printer');
			const vendorDefaults = deriveVendorDefaults(defaultValues.vendor);
			const next = {
				...defaultValues,
				name: autoName,
				language: vendorDefaults.language,
				port: vendorDefaults.port,
			};
			prevVendorRef.current = next.vendor;
			form.reset(next);
		}
		// eslint-disable-next-line react-hooks/set-state-in-effect -- vendor-change effect resetting probe state; pre-existing, surfaced when form.watch's compiler bailout went away. The hook does not compile regardless (try/finally). Follow-up: reset from the vendor select's onChange.
		setTestError(null);
		probeRequestIdRef.current += 1;
		setProbing(false);
		setDetectedVendor(null);
		setDetectedLanguage(null);
		setDetectedColumns(null);
		manualVendorRef.current = false;
		vendorConfirmedRef.current = false;
	}, [open, printer, prefill, form, printerCount, t, defaultValues, deriveVendorDefaults]);

	// Vendor change → derive language/port.
	//
	// The watched `vendor` is the TRIGGER; the form is the source of truth. Effects run in
	// declaration order within one commit, so on the pass right after `form.reset` the watch
	// still holds the PREVIOUS form's vendor — reading it compared the old form against the new
	// baseline, saw a vendor change that never happened, and derived the language over whatever
	// the profile had saved. That is how a Star printer saved as StarPRNT reopened as Star Line
	// Mode every time. `form.getValues` is never stale, so the comparison is always the real one
	// and there is no in-flight state to latch (a latch keyed to the reset's vendor gets stuck
	// forever when something else — `add-printer.tsx`'s generic→epson correction, say — changes
	// the vendor again before the watch ever publishes the latched value).
	React.useEffect(() => {
		const currentVendor = form.getValues('vendor');
		if (currentVendor !== prevVendorRef.current) {
			const previousVendor = prevVendorRef.current;
			prevVendorRef.current = currentVendor;
			const previousDefaults = deriveVendorDefaults(previousVendor);
			const d = deriveVendorDefaults(currentVendor);
			const currentPort = form.getValues('port');
			form.setValue('language', d.language);
			if (
				vendorConfirmedRef.current &&
				(currentPort == null || currentPort === previousDefaults.port)
			) {
				form.setValue('port', d.port);
			}
		}
	}, [vendor, form, deriveVendorDefaults]);

	// A probe of the saved address re-reads the saved printer: its fields are the profile's, not a
	// detection, so an edited printer never reads "detected" until another address answers.
	const savedAddress = printer ? (printer.address ?? '').trim() : null;

	// IP probe → auto-detect vendor (network only).
	React.useEffect(() => {
		if (connectionType !== 'network') {
			probeRequestIdRef.current += 1;
			// eslint-disable-next-line react-hooks/set-state-in-effect -- IP-probe effect clearing state when the connection type leaves 'network'; pre-existing, surfaced when form.watch's compiler bailout went away. The hook does not compile regardless (try/finally). Follow-up: clear from the connection-type onChange.
			setProbing(false);
			setDetectedVendor(null);
			setDetectedLanguage(null);
			setDetectedColumns(null);
			return;
		}
		const trimmed = address?.trim() ?? '';
		const requestId = ++probeRequestIdRef.current;
		if (!trimmed || !/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) {
			setDetectedVendor(null);
			setDetectedLanguage(null);
			setDetectedColumns(null);
			setProbing(false);
			return;
		}
		// A new address is a new printer: the last one's "detected" rows return to selects until this
		// address answers (Codex, #3732).
		setDetectedLanguage(null);
		setDetectedColumns(null);
		if (manualVendorRef.current) {
			setProbing(false);
			return;
		}
		const timer = setTimeout(() => {
			setProbing(true);
			const probes = createIdentifyProbes();
			identifyPrinter(trimmed, { name: form.getValues('name') }, probes, {
				port: form.getValues('port'),
			})
				.then((identity) => {
					if (probeRequestIdRef.current !== requestId) return;
					// #20: a vendor guessed from the name is not a detection. Only a lane the probe
					// actually answered on proves the printer is there and is what it says it is.
					if (identity.vendor && identity.lane) {
						const result = identity.vendor;
						vendorConfirmedRef.current = true;
						setDetectedVendor(result);
						form.setValue('vendor', result as PrinterFormValues['vendor']);
						const d = deriveVendorDefaults(result as PrinterFormValues['vendor']);
						form.setValue('language', d.language);
						form.setValue('port', d.port);
						if (canPrintLane(identity.lane.protocol, probes)) {
							form.setValue('port', identity.lane.port);
						}
						let wroteColumns: number | null = null;
						if (
							identity.columns !== undefined &&
							form.getValues('columns') === defaultValues.columns
						) {
							form.setValue('columns', identity.columns);
							wroteColumns = identity.columns;
						}
						const detection = trimmed !== savedAddress;
						setDetectedLanguage(detection ? d.language : null);
						setDetectedColumns(detection ? wroteColumns : null);
						if (detection) setDetectionId((id) => id + 1);
						prevVendorRef.current = result as PrinterFormValues['vendor'];
					} else {
						setDetectedVendor(null);
						setDetectedLanguage(null);
						setDetectedColumns(null);
					}
				})
				.catch((error) => {
					printerLogger.debug('Printer vendor probe failed', { context: { error: String(error) } });
					// A probe that never answered leaves nothing detected: the label must not claim a
					// printer the cashier has switched off.
					if (probeRequestIdRef.current === requestId) {
						setDetectedVendor(null);
						setDetectedLanguage(null);
						setDetectedColumns(null);
					}
				})
				.finally(() => {
					if (probeRequestIdRef.current === requestId) setProbing(false);
				});
		}, 500);
		return () => clearTimeout(timer);
	}, [address, connectionType, form, deriveVendorDefaults, defaultValues.columns, savedAddress]);

	const setManualVendor = React.useCallback(() => {
		manualVendorRef.current = true;
		vendorConfirmedRef.current = true;
		probeRequestIdRef.current += 1;
		setProbing(false);
		setDetectedVendor(null);
		setDetectedLanguage(null);
		setDetectedColumns(null);
	}, []);

	const buildProfile = React.useCallback(
		(data: PrinterFormValues): PrinterProfile => {
			const fields = buildPrinterProfileFields(
				{ ...data, name: data.name || 'Test' },
				{ printer, prefill }
			);
			return {
				id: printer?.id ?? `test-${Date.now()}`,
				...fields,
				isBuiltIn: printer?.isBuiltIn ?? false,
			};
		},
		[printer, prefill]
	);

	const handleTestPrint = React.useCallback(async () => {
		const data = form.getValues();
		setTestLoading(true);
		setTestError(null);
		try {
			const profile = buildProfile(data);
			await printerService.testPrint(profile, drawerDenied ? { openDrawer: false } : undefined);
			// Only an acknowledging lane may claim "printed"; a raw lane only knows it sent.
			Toast.show({
				title: (laneAcknowledgesPrint(profile)
					? t('settings.test_print_done')
					: t('settings.test_print_dispatched')
				).replace('%s', data.name || 'printer'),
				type: 'success',
			});
		} catch (err) {
			logTestPrintFailure(printerLogger, err, { source: 'printer-dialog' });
			setTestError(toTestPrintFailure(err));
		} finally {
			setTestLoading(false);
		}
	}, [form, buildProfile, printerService, t, drawerDenied]);

	const canOpenDrawer = React.useMemo(() => {
		const profile = buildProfile({
			...form.getValues(),
			connectionType,
			cloudPrinterId,
			cloudProvider,
		});
		return profileCanOpenDrawer(profile);
	}, [connectionType, cloudPrinterId, cloudProvider, form, buildProfile]);

	const handleOpenDrawer = React.useCallback(async () => {
		const data = form.getValues();
		setDrawerLoading(true);
		setTestError(null);
		try {
			await printerService.openDrawer(buildProfile(data));
			Toast.show({
				title: t('settings.cash_drawer_opened'),
				type: 'success',
			});
		} catch (err) {
			logTestPrintFailure(printerLogger, err, { source: 'printer-dialog' }, 'drawer');
			setTestError(toTestPrintFailure(err));
		} finally {
			setDrawerLoading(false);
		}
	}, [form, buildProfile, printerService, t]);

	const persistProfile = React.useCallback(
		(data: PrinterFormValues) =>
			savePrinterProfile(storeDB, buildPrinterProfileFields(data, { printer, prefill }), {
				id: printer?.id,
				reuseByAddress: true,
			}).then(({ id }) => id),
		[storeDB, printer, prefill]
	);

	// The profile is written whole and `savePrinterProfile` patches the document non-incrementally,
	// so two writes in flight (a picker sets several fields at once) would race on one revision:
	// each write waits for the one before it.
	const writeQueue = React.useRef<Promise<unknown>>(Promise.resolve());
	const { flush } = useRecordAutosave<PrinterFormValues, PrinterFormValues>({
		form,
		// The profile is written whole, so it goes only while the whole form is valid.
		before: () => {
			const valid = schema.safeParse(form.getValues()).success;
			if (!valid) void form.trigger();
			return valid;
		},
		compose: () => schema.parse(form.getValues()),
		persist: async (profile, root) => {
			const write = writeQueue.current.then(() => persistProfile(profile as PrinterFormValues));
			writeQueue.current = write.catch(() => undefined);
			try {
				await write;
				return true;
			} catch (error) {
				printerLogger.error('Failed to save printer profile', {
					showToast: true,
					code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
					context: { printerId: printer?.id, root, error: getErrorMessage(error) },
				});
				return false;
			}
		},
	});

	const handleClose = async () => {
		// The flush lands the pending edit; the queue is every write still in flight before it.
		await flush();
		await writeQueue.current;
		onClose();
	};

	return {
		form,
		testLoading,
		drawerLoading,
		testError,
		probing,
		detectedVendor,
		detectedLanguage,
		detectedColumns,
		detectionId,
		canOpenDrawer,
		setManualVendor,
		handleOpenDrawer,
		handleTestPrint,
		flush,
		handleClose,
	};
}
