import * as React from 'react';
import { View } from 'react-native';

import { format as formatDate } from 'date-fns/format';
import { decode } from 'html-entities';
import { useObservableSuspense } from 'observable-hooks';

import {
	AlertDialog,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from '@wcpos/components/alert-dialog';
import { RadioGroup, RadioGroupOption } from '@wcpos/components/radio-group';
import { useOverlayHost } from '@wcpos/components/lib/overlay-host';
import { Text } from '@wcpos/components/text';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import { type CarryTarget, readCarriedFrom } from '@wcpos/query/register-session';
import { Notice } from '@wcpos/components/notice';
import { isSentAwayFromTill, useDocField } from '@wcpos/query';
import type { ReadonlyStoreRecord, ReadonlyWpCredentialsRecord } from '@wcpos/query/user-db';

import { credentialsListResource } from '../../../../hooks/user-db-list-resources';
import { ageLabel } from './register-bar.helpers';
import { Ticking } from './ticking';
import { useSessionReport } from '../../../../services/register-session/use-session-report';
import { PrintSheet } from '../../receipt/print-sheet';
import { DrawerTile, SalesTile, useSalesToday } from './user-sheet';
import { useStoreSession } from '../../../../contexts/app-state';
import { useT } from '../../../../contexts/translations';
import { convertUTCStringToLocalDate } from '../../../../hooks/use-local-date';
import { resolveDayTimezone, useStoreDay, zoneOptions } from '../../../../hooks/use-store-day';
import {
	type Register,
	useRegisterDirectory,
} from '../../../../services/register/use-register-binding';
import { useRegisterSession } from '../../../../services/register-session/use-register-session';
import { useCurrencyFormat } from '../../hooks/use-currency-format';
import { useAwaitingStoreCount } from '../checkout/use-awaiting-store';
import { useOpenOrdersHandle } from '../contexts/current-order/use-open-orders-handle';

export type SwitchRequest =
	| { kind: 'cashier'; credential: ReadonlyWpCredentialsRecord }
	| { kind: 'store'; store: ReadonlyStoreRecord; carry?: CarryTarget }
	// `state` is the band's description line and `open` the same resolved session (device cache
	// first, then the directory row), so the confirm's two lines never disagree (CodeRabbit, #3046).
	| { kind: 'register'; register: Register; state: string; open: boolean }
	| { kind: 'sign-out' };

export function SwitchConfirm({
	request,
	onOpenChange,
	onConfirm,
	onSignOutAnyway,
}: {
	request: SwitchRequest | null;
	onOpenChange: (open: boolean) => void;
	onConfirm: (request: SwitchRequest) => void;
	onSignOutAnyway: () => void;
}) {
	const t = useT();
	// The sheet's host: an alert takes none of its own, so it is told it.
	const host = useOverlayHost();
	const online = useOnlineStatus().status === 'online-website-available';
	const [choice, setChoice] = React.useState('take');
	const [sheetOpen, setSheetOpen] = React.useState(false);
	const [printError, setPrintError] = React.useState('');
	const { print, doc } = useSessionReport(undefined, false, undefined, sheetOpen, 'handover');
	const [previous, setPrevious] = React.useState(request);
	if (request !== previous) {
		setPrevious(request);
		setChoice('take');
		setSheetOpen(false);
		setPrintError('');
	}
	const { wpCredentials, store, site } = useStoreSession();
	const credentials = useObservableSuspense(credentialsListResource(site));
	const { session, expected, blind, figuresPending, binding, unsyncedCount, allowed } =
		useRegisterSession();
	// The cashier's open carts from the same handle the POS layout owns (the rail's sheet renders
	// outside CurrentOrderProvider, so the context read would say none); never suspends.
	const openOrders = useOpenOrdersHandle(wpCredentials.id, store.id, binding.registerId);
	// A sent invoice has left the till (#3999): it is not a cart still open here.
	const carts = React.useSyncExternalStore(
		openOrders.subscribe,
		() =>
			openOrders.value.hits.filter(
				(hit) => !isSentAwayFromTill(hit.record.payload as Parameters<typeof isSentAwayFromTill>[0])
			).length
	);
	// The hand-over count is the cashier's day (the same read as the amount), never the register's.
	const { count: salesCount } = useSalesToday();
	// The target store's rows are asked fresh on every opening: another till may have opened or
	// closed its register since the directory last answered (Codex, #3046).
	const y = useRegisterDirectory(request?.kind === 'store' ? request.store.id : store.id, {
		fresh: request?.kind === 'store',
	});
	const unsent = useAwaitingStoreCount();
	const lastAccess = useDocField(wpCredentials, (v) => v.last_access);
	const signedIn = lastAccess ? new Date(lastAccess) : null;
	const { timezone } = useStoreDay();
	// A target store's register opened in THAT store's day when the store names one; otherwise
	// this store's day, never the device's.
	const zone =
		request?.kind === 'store' && request.store.timezone
			? resolveDayTimezone(request.store, site).timezone
			: timezone;
	const time = (date: Date) => formatDate(date, 'HH:mm', zoneOptions(zone));
	const { format } = useCurrencyFormat();
	const reason = figuresPending
		? t('register.figures_after_sync')
		: unsyncedCount > 0
			? t('register.send_sales_first', { count: unsyncedCount })
			: '';
	if (reason && choice !== 'leave') setChoice('leave');
	if (!request) return null;
	// The slip is a report: a cashier counting blind does not read it (the register panel's X-report rule).
	// The bound, open session itself, not `state.kind`: a directory retry still in flight reads as
	// `gate` while the drawer is bound and open (CodeRabbit, #4054).
	const handover =
		request.kind === 'cashier' &&
		binding.status === 'bound' &&
		session?.status === 'open' &&
		!blind;
	const openedDate = session?.opened_at_gmt
		? convertUTCStringToLocalDate(session.opened_at_gmt)
		: undefined;
	const reportDescription = (nowMs: number) =>
		[
			binding.registerName,
			store.name && decode(store.name),
			openedDate && t('register.open_since', { time: time(openedDate) }),
			openedDate && ageLabel(t, openedDate.getTime(), nowMs),
			credentials.find((row) => row.id === session?.opened_by)?.display_name ??
				t('register.unknown_cashier'),
		]
			.filter(Boolean)
			.join(' · ');
	let carry: CarryTarget | undefined;
	let title: string, description: string, confirm: string;
	let body: React.ReactNode;
	switch (request.kind) {
		case 'cashier': {
			const name = request.credential.display_name;
			title = t('register.hand_till_to', { name });
			description = t('register.hand_over_reloads', { name });
			if (binding.status === 'bound' && session)
				description += ' ' + t('register.drawer_stays_open_on', { register: binding.registerName });
			body = (
				<>
					<View className="flex-row gap-2">
						<SalesTile
							sub={[
								t('register.sales_count', { count: salesCount }),
								signedIn &&
									!Number.isNaN(signedIn.getTime()) &&
									t('register.on_the_till_since', { time: time(signedIn) }),
							]
								.filter(Boolean)
								.join(' · ')}
						/>
						<DrawerTile label={t('register.drawer_stays_at')} />
					</View>
					{(carts > 0 || unsent > 0) && (
						<Notice
							tone="info"
							testID="switch-confirm-waits"
							title={t('register.waits_here_for_you')}
							description={[
								carts > 0 && t('register.open_carts_count', { count: carts }),
								unsent > 0 && t('register.unsent_sales_count', { count: unsent }),
							]
								.filter(Boolean)
								.join(' · ')}
						/>
					)}
				</>
			);
			confirm = t('register.hand_over_to', { name });
			break;
		}
		case 'store': {
			const name = decode(request.store.name ?? '');
			const target =
				y.registers.find((r) => r.id === y.registerId) ??
				(y.registers.length === 1 ? y.registers[0] : undefined);
			// Until the target's directory has answered once, say nothing about its register: an
			// empty list is "not loaded yet", not "you'll choose one" (CodeRabbit, #3046).
			const known = y.loaded || y.registers.length > 0;
			// The carry opens the drawer at the target register.
			const offered =
				allowed.openSession &&
				binding.status === 'bound' &&
				session?.status === 'open' &&
				online &&
				target &&
				!target.session;
			if (offered) {
				if (!reason && choice === 'take')
					carry = {
						store: { id: request.store.id!, name: request.store.name ?? '' },
						register: { id: target.id, name: target.name },
					};
				const back =
					readCarriedFrom(site.uuid!, binding.registerId!, session.id)?.store_id ===
					request.store.id;
				body = (
					<RadioGroup
						testID="switch-confirm-carry"
						value={reason ? 'leave' : choice}
						onValueChange={setChoice}
					>
						<RadioGroupOption
							testID="switch-confirm-carry-take"
							value="take"
							disabled={!!reason}
							label={back ? t('register.take_drawer_back') : t('register.take_drawer')}
							description={t('register.take_drawer_hint', {
								register: binding.registerName,
								target: target.name,
							})}
						/>
						{!!reason && (
							<Text testID="switch-confirm-carry-reason" variant="help">
								{reason}
							</Text>
						)}
						<RadioGroupOption
							testID="switch-confirm-carry-leave"
							value="leave"
							label={t('register.leave_drawer')}
						/>
					</RadioGroup>
				);
			}
			title = t('register.switch_to_question', { name });
			description = [
				t('register.store_switch_reloads', { name }),
				known &&
					(target
						? target.session
							? t('register.store_register_open_since', {
									time: time(convertUTCStringToLocalDate(target.session.opened_at_gmt)),
								})
							: t('register.store_register_closed')
						: t('register.store_register_choose')),
				session && !carry && t('register.drawer_stays_here', { register: binding.registerName }),
			]
				.filter(Boolean)
				.join(' ');
			confirm = t('register.switch_to', { name });
			break;
		}
		case 'register': {
			const name = request.register.name;
			title = t('register.switch_to_question', { name });
			description = session
				? t('register.register_switch_moves_device', { name, current: binding.registerName })
				: t('register.register_switch_moves_device_short', { name });
			body = (
				<Notice
					tone="info"
					title={request.state}
					description={request.open ? t('register.you_join_it') : t('register.you_open_with_float')}
				/>
			);
			confirm = t('register.switch_to', { name });
			break;
		}
		case 'sign-out':
			title =
				blind || figuresPending
					? t('register.still_open_close_first_blind', { name: binding.registerName })
					: t('register.still_open_close_first', {
							name: binding.registerName,
							amount: format(Number(expected.cash ?? 0)),
						});
			description = t('register.open_till_stays_open');
			if (figuresPending) description += ' ' + t('register.figures_after_sync');
			confirm = t('register.close_register');
	}
	// The confirmation steps aside while the slip is up (its scrim would sit above the sheet) and
	// returns when the sheet closes, request intact, so the cashier can then confirm the hand-over.
	return (
		<>
			<AlertDialog open={!sheetOpen} onOpenChange={onOpenChange}>
				<AlertDialogContent portalHost={host} testID="switch-confirm">
					<AlertDialogHeader>
						<AlertDialogTitle>{title}</AlertDialogTitle>
						<AlertDialogDescription>{description}</AlertDialogDescription>
					</AlertDialogHeader>
					{body && <View className="gap-4 px-4">{body}</View>}
					<AlertDialogFooter
						cancel={{ testID: 'switch-confirm-cancel', onPress: () => onOpenChange(false) }}
						confirm={{
							label: confirm,
							testID: 'switch-confirm-confirm',
							disabled: request.kind === 'sign-out' && figuresPending,
							onPress: () => {
								onConfirm(request.kind === 'store' && carry ? { ...request, carry } : request);
								onOpenChange(false);
							},
						}}
						secondary={
							request.kind === 'sign-out'
								? {
										label: t('register.sign_out_anyway'),
										testID: 'switch-confirm-secondary',
										onPress: () => {
											onSignOutAnyway();
											onOpenChange(false);
										},
									}
								: handover
									? {
											label: t('register.print_handover_slip'),
											testID: 'switch-confirm-handover',
											onPress: () => setSheetOpen(true),
										}
									: undefined
						}
					/>
				</AlertDialogContent>
			</AlertDialog>
			<PrintSheet
				open={sheetOpen && handover}
				onOpenChange={setSheetOpen}
				doc={doc}
				title={t('register.handover_slip')}
				description={<Ticking>{reportDescription}</Ticking>}
				printLabel={t('register.print_handover_slip')}
				error={printError || doc.documentError?.message || null}
				onPrint={async () => {
					setPrintError('');
					try {
						await print();
					} catch (e) {
						setPrintError(
							e instanceof Error && e.message === 'reports.reprint_failed'
								? t('reports.reprint_failed')
								: String(e)
						);
					}
				}}
				testID="switch-confirm-handover-sheet"
			/>
		</>
	);
}
