import * as React from 'react';
import { type KeyDownEvent, View, type ViewInstance } from 'react-native';

import type { ReadonlySiteRecord, ReadonlyWpCredentialsRecord } from '@wcpos/query/user-db';
import { Button } from '@wcpos/components/button';
import {
	decimalRow,
	DIGIT_ROWS,
	Keypad,
	type KeypadKey,
	keypadKeyName,
} from '@wcpos/components/keypad';
import { cn } from '@wcpos/components/lib/utils';
import { StatusBadge } from '@wcpos/components/status-badge';
import { Text } from '@wcpos/components/text';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import { log } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import { Platform } from '@wcpos/utils/platform';

import { useT } from '../../../../contexts/translations';
import { useWcposAuth } from '../../../../hooks/use-wcpos-auth';
import {
	PIN_PATTERN,
	storePinVerifier,
	verifyPinOffline,
	verifyPinOnline,
} from '../../../../services/till-lock';
import { useLoginHandler } from '../../../auth/hooks/use-login-handler';
import { useRestHttpClient } from '../../hooks/use-rest-http-client';

const PIN_MAX = 6;
const PHYSICAL_KEYS: Record<string, string> = { Backspace: 'backspace', Enter: 'enter' };

/**
 * The cashier's PIN, from the keypad or a physical keyboard. The digits live in this pane's state
 * only: cleared on submit and gone with the pane on back or close. Never logged, never stored.
 */
export function PinPane({
	credential,
	submitLabel,
	onVerified,
	onNoPin,
}: {
	credential: ReadonlyWpCredentialsRecord;
	submitLabel: string;
	onVerified: () => void;
	onNoPin: () => void;
}) {
	const t = useT();
	const http = useRestHttpClient();
	const online = useOnlineStatus().status === 'online-website-available';
	const [pin, setPin] = React.useState('');
	const [checking, setChecking] = React.useState(false);
	const [problem, setProblem] = React.useState<{ text: string; wrong?: boolean } | null>(null);
	// A lockout holds the pad; `offline` adds the badge when the device itself said so.
	const [held, setHeld] = React.useState<'online' | 'offline' | null>(null);
	const inert = checking || held !== null;
	const checkConnection = { text: t('register.check_connection_then_try_again') };
	// On web the pane holds focus from the start, so typed digits land without a click first.
	const root = React.useRef<ViewInstance>(null);
	React.useEffect(() => {
		if (Platform.isWeb) root.current?.focus();
	}, []);

	const submit = async () => {
		if (inert || !PIN_PATTERN.test(pin)) return;
		const entered = pin;
		const id = credential.id!;
		setPin('');
		setProblem(null);
		setChecking(true);
		try {
			const answer = online ? await verifyPinOnline(http, id, entered) : { kind: 'unreachable' };
			if (answer.kind === 'ok' && 'verifier' in answer) {
				await storePinVerifier(id, answer.verifier, { lift: true });
				return onVerified();
			}
			if (answer.kind === 'wrong')
				return setProblem({ text: t('register.wrong_pin'), wrong: true });
			if (answer.kind === 'locked' && 'minutes' in answer) {
				setHeld('online');
				return setProblem({
					text: t('register.pin_tries_locked', { minutes: answer.minutes }),
				});
			}
			if (answer.kind === 'no-pin') {
				// The store removed the PIN: this device's verifier goes too, so it never unlocks offline.
				await storePinVerifier(id, null);
				return onNoPin();
			}
			if (answer.kind === 'refused') return setProblem(checkConnection);
			const offline = await verifyPinOffline(id, entered);
			if (offline === 'ok') return onVerified();
			if (offline === 'wrong') return setProblem({ text: t('register.wrong_pin'), wrong: true });
			if (offline === 'locked') {
				setHeld('offline');
				const name = credential.display_name;
				return setProblem({ text: t('register.pin_locked_on_device', { name }) });
			}
			setProblem(checkConnection);
		} finally {
			setChecking(false);
		}
	};

	const press = (name: string) => {
		if (inert) return;
		if (name === 'enter') return void submit();
		setProblem(null);
		if (name === 'backspace') return setPin((value) => value.slice(0, -1));
		if (/^[0-9]$/.test(name)) setPin((value) => (value.length >= PIN_MAX ? value : value + name));
	};
	const onKeyDown = (event: KeyDownEvent) => {
		const { key, metaKey, ctrlKey, altKey } = event.nativeEvent;
		if (metaKey || ctrlKey || altKey) return;
		const name = keypadKeyName(key, PHYSICAL_KEYS);
		if (!name) return;
		event.preventDefault();
		press(name);
	};
	const rows: KeypadKey[][] = [...DIGIT_ROWS, decimalRow(undefined, t('common.backspace'))].map(
		(row) => row.map((key) => ({ ...key, disabled: inert }))
	);

	return (
		<View
			ref={root}
			tabIndex={Platform.isWeb ? -1 : undefined}
			className="web:outline-none gap-3"
			onKeyDown={Platform.isWeb ? onKeyDown : undefined}
		>
			{held === 'offline' && <StatusBadge label={t('common.status_offline')} variant="muted" />}
			<View
				testID="pin-pane-field"
				className={cn(
					'h-ctl items-center justify-center rounded-md border',
					problem?.wrong ? 'border-bad' : 'border-border'
				)}
			>
				<Text className={pin ? 'text-xl tracking-widest' : 'text-muted-foreground'}>
					{pin ? '•'.repeat(pin.length) : t('register.enter_pin')}
				</Text>
			</View>
			{problem && (
				<Text testID="pin-pane-error" className="text-bad">
					{problem.text}
				</Text>
			)}
			<Keypad testID="pin-pane-keypad" rows={rows} onPress={press} />
			<Button
				testID="pin-pane-submit"
				size="lg"
				className="w-full"
				loading={checking}
				disabled={inert || !PIN_PATTERN.test(pin)}
				onPress={() => void submit()}
			>
				{submitLabel}
			</Button>
		</View>
	);
}

/**
 * A cashier with no PIN: the store checks the password on its own WordPress sign-in, which
 * enforces the password and the shared lockout. Online only; another account that signs in is
 * saved, as "Another account…" saves it, and changes nothing here.
 */
export function PasswordPane({
	site,
	credential,
	submitLabel,
	onSignedIn,
}: {
	site: Pick<ReadonlySiteRecord, 'uuid' | 'name' | 'wcpos_login_url'>;
	credential: ReadonlyWpCredentialsRecord;
	submitLabel: string;
	onSignedIn: () => void;
}) {
	const t = useT();
	const { handleLoginSuccess, isProcessing } = useLoginHandler(site);
	const { isReady, response, promptAsync } = useWcposAuth({
		site: { wcpos_login_url: site.wcpos_login_url ?? '', name: site.name ?? '' },
		claimKey: 'add-user',
	});
	const handled = React.useRef<unknown>(null);
	// The sign-in answers asynchronously, through the auth hook's response; each answer is taken once.
	React.useEffect(() => {
		if (!response || handled.current === response) return;
		handled.current = response;
		if (response.type === 'success' && response.params) {
			const { params } = response;
			// handleLoginSuccess reports its own failure (row + toast) before rethrowing.
			void handleLoginSuccess({ params }).then(
				() => params.uuid === credential.uuid && onSignedIn(),
				() => undefined
			);
		} else if (response.type === 'error' && !response.reported) {
			log.error('Sign-in to take over the till failed', {
				code: ERROR_CODES.AUTH_UNEXPECTED,
				showToast: true,
				context: { errorDetails: response.error },
			});
		}
	}, [response, handleLoginSuccess, credential.uuid, onSignedIn]);
	return (
		<View className="gap-3">
			<Text>{t('register.no_pin_password_help', { name: credential.display_name })}</Text>
			<Button
				testID="password-pane-submit"
				size="lg"
				className="w-full"
				loading={isProcessing}
				disabled={!isReady || isProcessing}
				onPress={() => void promptAsync()}
			>
				{submitLabel}
			</Button>
		</View>
	);
}
