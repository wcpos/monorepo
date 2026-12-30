import * as React from 'react';
import { View } from 'react-native';

import { useIsPhone } from '@wcpos/components/lib/device';
import { Button } from '@wcpos/components/button';
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@wcpos/components/dialog';
import { Input } from '@wcpos/components/input';
import { Text } from '@wcpos/components/text';
import { TileGrid } from '@wcpos/components/tile-grid';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import { useDocField } from '@wcpos/query';
import { fromMinor } from '@wcpos/order-math';
import { type ClosureRow, mintUuid } from '@wcpos/query/register-session';

import { usePageSheetHost } from '../../components/page-sheet-host';
import { useUserCapabilities } from '../../hooks/use-user-capabilities';
import { useViewedStore } from '../../../../hooks/use-store-day';
import { useT } from '../../../../contexts/translations';
import { useExclusive } from '../../hooks/use-exclusive';
import { useRestHttpClient } from '../../hooks/use-rest-http-client';
import { ApprovalFields, DenominationTile, RegisterAmount } from '../../components/register-count';
import {
	countDecimals,
	denominationTotal,
	validAmount,
} from '../../../../services/register-session/count-money';
import { denominations } from '../../../../services/register-session/count-denominations';
import {
	type Correction,
	deriveSettled,
} from '../../../../services/register-session/settled-figures';

// Closures_Controller caps a correction reason at 500 characters.
const RECOUNT_REASON_LIMIT = 500;

export function RecountSheet({
	row,
	corrections = [],
	onSaved,
	onOpenChange,
}: {
	row: ClosureRow;
	corrections?: readonly Correction[];
	onSaved: () => void | Promise<void>;
	onOpenChange: (open: boolean) => void;
}) {
	const host = usePageSheetHost();
	const t = useT();
	const http = useRestHttpClient();
	const { caps } = useUserCapabilities();
	const store = useViewedStore(row.store_id ?? 0);
	const settings = useDocField(store, (value) => value);
	const currency = settings?.currency;
	const decimals = countDecimals(settings?.price_num_decimals);
	const currencyOptions = {
		currency,
		currencyPosition: settings?.currency_pos,
		decimalScale: settings?.price_num_decimals,
		decimalSeparator: settings?.price_decimal_sep,
		thousandSeparator: settings?.price_thousand_sep,
	};
	const manager = caps.canManageClosures;
	const online = useOnlineStatus().status === 'online-website-available';
	const phone = useIsPhone();
	const [counted, setCounted] = React.useState<Record<string, string>>(() => {
		const { settled } = deriveSettled(row, corrections);
		return Object.fromEntries(
			Object.keys({ cash: '', ...settled.expected, ...settled.counted }).map((key) => [key, ''])
		);
	});
	const [pieces, setPieces] = React.useState<Record<string, number>>({});
	const [notesOpen, setNotesOpen] = React.useState(false);
	const [reason, setReason] = React.useState('');
	const [username, setUsername] = React.useState('');
	const [password, setPassword] = React.useState('');
	// Duplicate taps must not append two fiscal corrections.
	const { busy, exclusive } = useExclusive();
	const request = React.useRef<{ key: string; id: string } | null>(null);
	const [error, setError] = React.useState('');
	const faces = denominations[currency ?? ''] ?? denominations.default;
	const amounts = {
		...counted,
		cash: Object.keys(pieces).length
			? fromMinor(denominationTotal(pieces, decimals), decimals)
			: counted.cash,
	};
	const reasonTooLong = [...reason.trim()].length > RECOUNT_REASON_LIMIT;
	const invalid =
		!online ||
		Object.values(amounts).some((value) => !validAmount(value, decimals)) ||
		!reason.trim() ||
		reasonTooLong ||
		(!manager && (!username.trim() || !password));
	const runSave = async () => {
		if (invalid) return;
		setError('');
		const key = JSON.stringify([row.id, amounts, reason.trim(), username.trim(), password]);
		if (request.current?.key !== key) request.current = { key, id: mintUuid() };
		const closureId = row.server_closure_id ?? row.id;
		let recorded = false;
		try {
			const response = await http.post(`closures/${closureId}/recount`, {
				id: request.current.id,
				counted: amounts,
				reason: reason.trim(),
				...(!manager ? { approval: { username: username.trim(), password } } : {}),
			});
			// A 200 can come from something else, such as a Wi-Fi login page. The store names the closure (#4466).
			if (response?.data?.id !== closureId) throw new Error('store_answer_unknown');
			recorded = true;
			await onSaved();
			request.current = null;
			setPassword('');
			onOpenChange(false);
		} catch (e) {
			const response = (e as { response?: { status?: number; data?: { code?: string } } }).response;
			// The recount route locks the approving account after repeated wrong passwords; a
			// failure from the refresh after a recorded recount is not that route's answer.
			const locked =
				!recorded && (response?.data?.code === 'wcpos_approval_locked' || response?.status === 429);
			setError(locked ? t('register.approval_locked') : t('reports.recount_failed'));
		}
	};
	const save = () => exclusive('save', runSave);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!busy) onOpenChange(open);
			}}
		>
			<DialogContent
				portalHost={host}
				side={phone ? 'bottom' : 'right'}
				testID="recount-sheet"
				closeLabel={t('common.close')}
				closeButtonProps={{ testID: 'recount-close' }}
			>
				<DialogHeader>
					<DialogTitle>{t('reports.recount')}</DialogTitle>
				</DialogHeader>
				<DialogBody contentContainerClassName="gap-3">
					{!online && <Text testID="recount-offline">{t('reports.recount_offline')}</Text>}
					{Object.entries(amounts).map(([method, value]) => (
						<View key={method} testID={`recount-tender-${method}`} className="gap-2">
							<Text>{t('register.tender_counted', { method })}</Text>
							<RegisterAmount
								currencyOptions={currencyOptions}
								testID={`recount-${method}`}
								value={value}
								onChangeText={(amount) => {
									if (method === 'cash') setPieces({});
									setCounted({ ...counted, [method]: amount });
								}}
							/>
						</View>
					))}
					<Button
						testID="recount-denominations"
						variant="ghost"
						onPress={() => setNotesOpen(!notesOpen)}
					>
						{t('register.count_by_denominations')}
					</Button>
					{notesOpen && (
						<TileGrid columns={4}>
							{faces.map((face) => (
								<DenominationTile
									currencyOptions={currencyOptions}
									key={face}
									value={face}
									pieces={pieces[face] ?? 0}
									add={(n) =>
										setPieces((previous) => ({ ...previous, [face]: (previous[face] ?? 0) + n }))
									}
								/>
							))}
						</TileGrid>
					)}
					<Text>{t('reports.recount_reason')}</Text>
					<Input
						testID="recount-reason"
						maxLength={RECOUNT_REASON_LIMIT}
						className="min-h-12"
						value={reason}
						onChangeText={setReason}
					/>
					{!manager && (
						<>
							<Text>{t('register.manager_approval')}</Text>
							<ApprovalFields {...{ username, password, setUsername, setPassword }} />
						</>
					)}
					{!!error && <Text testID="recount-error">{error}</Text>}
				</DialogBody>
				{reasonTooLong && (
					<Text testID="recount-reason-error" className="text-bad">
						{t('reports.recount_reason_too_long', { limit: RECOUNT_REASON_LIMIT })}
					</Text>
				)}
				<DialogFooter
					intent={{
						label: t('reports.recount_save'),
						testID: 'recount-save',
						loading: busy,
						disabled: invalid,
						onPress: () => void save(),
					}}
				/>
			</DialogContent>
		</Dialog>
	);
}
