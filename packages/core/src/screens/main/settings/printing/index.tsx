import * as React from 'react';

import { useObservableState } from 'observable-hooks';
import { map } from 'rxjs/operators';

import * as Alert from '@wcpos/components/alert-dialog';
import { Button } from '@wcpos/components/button';
import { DeviceList } from '@wcpos/components/device-row';
import { DocsLink } from '@wcpos/components/docs-link';
import { EmptyState } from '@wcpos/components/empty-state';
import { Text } from '@wcpos/components/text';
import { Toast } from '@wcpos/components/toast';
import { VStack } from '@wcpos/components/vstack';
import {
	type ActiveTemplate,
	deletePrinterProfile,
	observeTemplatePrinterOverrides,
	setDefaultPrinterProfile,
	setTemplatePrinterOverride,
} from '@wcpos/query';
import { PrinterService, resolvePrinter } from '@wcpos/printer';
import type { DiscoveredPrinter, PrinterProfile } from '@wcpos/printer';
import { usesSystemPrintDialog } from '@wcpos/printer/transport/device-key';
import { getLogger } from '@wcpos/utils/logger';

import { PrinterRow } from './printer-row';
import { TemplateRow } from './template-row';
import { useEnsureSystemPrinter } from './use-ensure-system-printer';
import { AUTO_VALUE, laneAcknowledgesPrint } from './utils';
import { SettingsSection } from '../components/settings-section';
import { PrinterDialog } from '../printer/add-printer';
import { describePrinterError, printerErrorText } from '../printer/describe-printer-error';
import { useAvailablePrinterProfiles } from '../printer/use-available-printer-profiles';
import { createCloudEnqueueFactory } from '../../hooks/use-cloud-enqueue';
import { useRestHttpClient } from '../../hooks/use-rest-http-client';
import { useUserCapabilities } from '../../hooks/use-user-capabilities';
import { logTestPrintFailure } from '../../hooks/use-print/print-failure';
import { useActiveTemplates } from '../../receipt/hooks/use-active-templates';
import { useStoreSession } from '../../../../contexts/app-state';
import { PRINTER_DOCS_URL } from '../printer/printer-docs';
import { useT } from '../../../../contexts/translations';

const printingLogger = getLogger(['wcpos', 'settings', 'printing']);

export function PrintingSettings() {
	const t = useT();
	const { storeDB } = useStoreSession();
	// The dialog is open while `pendingDelete` is set; `deleteTarget` outlives it so the title
	// keeps naming the printer through the exit animation instead of reading "Delete ?".
	const [pendingDelete, setPendingDelete] = React.useState<PrinterProfile>();
	const [deleteTarget, setDeleteTarget] = React.useState<PrinterProfile>();
	const [dialogOpen, setDialogOpen] = React.useState(false);
	const [editingPrinter, setEditingPrinter] = React.useState<PrinterProfile | undefined>();
	const [prefilledPrinter, setPrefilledPrinter] = React.useState<
		Partial<DiscoveredPrinter> | undefined
	>();
	const [testingPrinterIds, setTestingPrinterIds] = React.useState<Set<string>>(new Set());
	// A test print opens no drawer for a registry cashier without open_woocommerce_pos_drawer (#4094).
	const { caps, registry } = useUserCapabilities();
	const drawerDenied = registry && !caps.canOpenDrawer;
	const cloudHttp = useRestHttpClient();
	const cloudEnqueueFactory = React.useMemo(
		() => createCloudEnqueueFactory(cloudHttp),
		[cloudHttp]
	);
	const printerService = React.useMemo(
		() => new PrinterService({ cloudEnqueueFactory }),
		[cloudEnqueueFactory]
	);
	const receiptTemplates = useActiveTemplates('receipt');
	const reportTemplates = useActiveTemplates('report');
	const closureTemplates = useActiveTemplates('closure');
	const { printers, isLoading } = useAvailablePrinterProfiles({ refresh: true });

	useEnsureSystemPrinter(storeDB);

	React.useEffect(() => {
		return () => {
			void printerService.dispose();
		};
	}, [printerService]);

	// Subscribe to all overrides through the reset-following named read (CodeRabbit, #2694).
	const overrides$ = React.useMemo(
		() =>
			observeTemplatePrinterOverrides(storeDB).pipe(
				map((docs) => {
					const m = new Map<string, string>();
					for (const doc of docs) m.set(doc.template_id, doc.printer_profile_id);
					return m;
				})
			),
		[storeDB]
	);
	const overrides = useObservableState(overrides$, new Map<string, string>());

	const autoMatchLabel = React.useCallback(
		(tmpl: ActiveTemplate) => {
			const templateInfo = {
				id: String(tmpl.id),
				output_type: tmpl.output_type ?? 'html',
				paper_width: tmpl.paper_width ?? null,
			};
			const matched = resolvePrinter({
				template: templateInfo,
				overrides: new Map(),
				profiles: printers,
			});
			if (matched) {
				return `${t('common.auto')} — ${matched.name}`;
			}
			return `${t('common.auto')} — ${t('receipt.print_dialog')}`;
		},
		[printers, t]
	);

	const handleRoutingChange = React.useCallback(
		(templateId: string, printerId: string) =>
			setTemplatePrinterOverride(storeDB, templateId, printerId === AUTO_VALUE ? null : printerId),
		[storeDB]
	);

	const handleDelete = (id: string) => {
		const printer = printers.find((candidate) => candidate.id === id);
		setDeleteTarget(printer);
		setPendingDelete(printer);
	};

	const confirmDelete = React.useCallback(async () => {
		if (!pendingDelete) return;
		const id = pendingDelete.id;
		setPendingDelete(undefined);
		await deletePrinterProfile(storeDB, id);
	}, [storeDB, pendingDelete]);

	const handleSetDefault = React.useCallback(
		(id: string) => setDefaultPrinterProfile(storeDB, id),
		[storeDB]
	);

	const handleTestPrint = React.useCallback(
		async (profile: PrinterProfile) => {
			setTestingPrinterIds((prev) => new Set(prev).add(profile.id));
			try {
				if (profile.connectionType === 'cloud') {
					if (!profile.cloudPrinterId) {
						throw new Error('Cloud printer profile is missing a cloudPrinterId');
					}
					await cloudHttp.post('/print-jobs/test', {
						printer_id: profile.cloudPrinterId,
					});
				} else {
					await printerService.testPrint(profile, drawerDenied ? { openDrawer: false } : undefined);
				}
				// Only a lane that answers proves the paper moved; everything else was merely sent.
				Toast.show({
					title: (laneAcknowledgesPrint(profile)
						? t('settings.test_print_done')
						: t('settings.test_print_dispatched')
					).replace('%s', profile.name),
					type: 'success',
				});
			} catch (err) {
				logTestPrintFailure(printingLogger, err, { source: 'printing-settings' });
				const { key } = describePrinterError(err);
				Toast.show({
					title: printerErrorText(key, t),
					// The generic line names no next step; the specific ones already do.
					...(key === 'settings.setup_err_generic'
						? { description: t('settings.setup_err_generic_hint') }
						: {}),
					type: 'error',
				});
			} finally {
				setTestingPrinterIds((prev) => {
					const next = new Set(prev);
					next.delete(profile.id);
					return next;
				});
			}
		},
		[cloudHttp, printerService, t, drawerDenied]
	);

	const openAddDialog = React.useCallback(() => {
		setPrefilledPrinter(undefined);
		setEditingPrinter(undefined);
		setDialogOpen(true);
	}, []);

	const openEditDialog = React.useCallback((profile: PrinterProfile) => {
		setPrefilledPrinter(undefined);
		setEditingPrinter(profile);
		setDialogOpen(true);
	}, []);

	const renderTemplateSection = (
		type: 'receipt' | 'report' | 'closure',
		templates: ActiveTemplate[]
	) => (
		<SettingsSection
			title={
				{
					receipt: t('receipt.receipt_templates'),
					report: t('settings.report_templates'),
					closure: t('settings.closure_templates'),
				}[type]
			}
			description={t('settings.templates_description')}
		>
			{templates.length === 0 ? (
				<EmptyState kind="empty" size="inline" title={t('settings.no_templates')} />
			) : (
				<DeviceList>
					{templates.map((tmpl) => {
						const tmplId = String(tmpl.id);
						const currentOverride = overrides.get(tmplId);
						const autoLabel = autoMatchLabel(tmpl);
						const selectedPrinter = currentOverride
							? printers.find((p) => p.id === currentOverride)
							: null;
						const isUnavailableOverride = Boolean(currentOverride && !selectedPrinter);
						const currentValue =
							currentOverride && (selectedPrinter || isUnavailableOverride)
								? currentOverride
								: AUTO_VALUE;
						const selectedLabel = selectedPrinter
							? selectedPrinter.name
							: isUnavailableOverride
								? t('settings.printer_unavailable')
								: autoLabel;

						return (
							<TemplateRow
								key={tmplId}
								template={tmpl}
								currentValue={currentValue}
								selectedLabel={selectedLabel}
								autoLabel={autoLabel}
								printers={printers}
								unavailablePrinterId={isUnavailableOverride ? currentOverride : undefined}
								onRoutingChange={handleRoutingChange}
							/>
						);
					})}
				</DeviceList>
			)}
		</SettingsSection>
	);

	const nonBuiltInCount = printers.filter((p) => !p.isBuiltIn).length;
	// A Windows winspool queue is also `connectionType: 'system'`; only the Print Dialog is invisible.
	const hasVisiblePrinterTargets = printers.some((p) => !usesSystemPrintDialog(p));

	return (
		<VStack className="gap-5">
			{/* Printers section */}
			<SettingsSection
				first
				title={t('settings.printers')}
				description={t('settings.printers_description')}
			>
				{isLoading ? null : !hasVisiblePrinterTargets ? (
					<EmptyState
						testID="printers-empty-state"
						kind="empty"
						icon="print"
						title={t('settings.no_printers_configured')}
						description={t('settings.no_printers_body')}
						docs={{
							label: t('settings.setup_open_guide'),
							href: PRINTER_DOCS_URL,
							testID: 'printing-printer-guide-link',
						}}
					/>
				) : (
					<DeviceList>
						{printers.map((profile) => (
							<PrinterRow
								key={profile.id}
								profile={profile}
								isTesting={testingPrinterIds.has(profile.id)}
								onTest={handleTestPrint}
								onEdit={openEditDialog}
								onSetDefault={handleSetDefault}
								onDelete={handleDelete}
							/>
						))}
					</DeviceList>
				)}
				{/* The page's add control, not the empty state's: primary until a printer exists. */}
				{isLoading ? null : (
					<Button
						variant={hasVisiblePrinterTargets ? 'outline' : 'default'}
						size="sm"
						leftIcon="plus"
						className="self-start"
						onPress={openAddDialog}
						testID="printing-add-printer-button"
					>
						<Text>{t('settings.add_printer')}</Text>
					</Button>
				)}
				<DocsLink testID="printing-having-trouble" href={PRINTER_DOCS_URL}>
					{t('settings.having_trouble')}
				</DocsLink>
			</SettingsSection>

			{renderTemplateSection('receipt', receiptTemplates)}
			{renderTemplateSection('report', reportTemplates)}
			{renderTemplateSection('closure', closureTemplates)}

			<Alert.AlertDialog
				open={!!pendingDelete}
				onOpenChange={(open) => !open && setPendingDelete(undefined)}
			>
				<Alert.AlertDialogContent>
					<Alert.AlertDialogHeader>
						<Alert.AlertDialogTitle>
							{t('settings.delete_printer_title', { name: deleteTarget?.name })}
						</Alert.AlertDialogTitle>
						<Alert.AlertDialogDescription>
							{t('settings.delete_printer_description')}
						</Alert.AlertDialogDescription>
					</Alert.AlertDialogHeader>
					<Alert.AlertDialogFooter
						cancel={{ testID: `printer-row-${deleteTarget?.id}-delete-cancel` }}
						confirm={{
							label: t('common.delete'),
							destructive: true,
							testID: `printer-row-${deleteTarget?.id}-delete-confirm`,
							onPress: () => void confirmDelete(),
						}}
					/>
				</Alert.AlertDialogContent>
			</Alert.AlertDialog>
			<PrinterDialog
				open={dialogOpen}
				onOpenChange={setDialogOpen}
				onClose={() => {
					setDialogOpen(false);
					setEditingPrinter(undefined);
					setPrefilledPrinter(undefined);
				}}
				printer={editingPrinter}
				printerCount={nonBuiltInCount}
				prefill={prefilledPrinter}
			/>
		</VStack>
	);
}
