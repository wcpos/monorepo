import * as React from 'react';

import { zodResolver } from '@hookform/resolvers/zod';
import { useForm, useWatch } from 'react-hook-form';
import * as z from 'zod';

import { isExpectedPreflightBlock } from '@wcpos/hooks/use-http-client/is-expected-preflight-block';
import { DialogBody, DialogFooter, useDialog } from '@wcpos/components/dialog';
import { Form, FormField, FormInput, FormSwitch } from '@wcpos/components/form';
import { Text } from '@wcpos/components/text';
import { Toast } from '@wcpos/components/toast';
import { VStack } from '@wcpos/components/vstack';
import { useOnlineStatus } from '@wcpos/hooks/use-online-status';
import { type EngineRecord, useRecordField } from '@wcpos/query';
import { getErrorMessage, getLogger } from '@wcpos/utils/logger';
import { ERROR_CODES } from '@wcpos/utils/logger/generated/error-codes.generated';
import {
	classifyEmailSendError,
	type EmailSendFailure,
	enqueueReceiptEmail,
	ORDER_EMAIL_NO_RECIPIENT,
	receiptEmailPostRequest,
} from '@wcpos/query/receipt-email-queue';

import { useT } from '../../../contexts/translations';
import { FormErrors } from '../components/form-errors';
import { useRestHttpClient } from '../hooks/use-rest-http-client';
import { useUserCapabilities } from '../hooks/use-user-capabilities';
import { useAppState } from '../../../contexts/app-state';

const httpLogger = getLogger(['wcpos', 'http', 'rest']);
const queueLogger = getLogger(['wcpos', 'receipt', 'emailQueue']);

const formSchema = z.object({
	email: z.string().email(),
	saveEmail: z.boolean(),
});
/** Without contact details a blank address is allowed: the store sends to the one on file (roadmap#633). */
const onFileFormSchema = formSchema.extend({
	email: z.union([z.literal(''), z.string().email()]),
});

interface Props {
	order: EngineRecord<'orders'>;
	/** The receipt document's local-only rule: a sale the store has not heard queues as offline. */
	localOnly?: boolean;
}

/**
 * Send a receipt by email — and, when the till cannot reach the server, promise
 * to send it later and keep that promise (#165).
 *
 * The button stays enabled offline. A cashier who taps Send does not want to be
 * told to come back when the wifi is fixed; they want the email to go out. So
 * the tap writes a durable queue row and the drain posts it when the connection
 * returns. The one thing that is never queued is a failure that cannot improve
 * with time — a rejected address earns the same 400 forever, and hiding it
 * behind "queued" would be a lie.
 */
export function EmailForm({ order, localOnly = false }: Props) {
	const http = useRestHttpClient();
	const { storeDB } = useAppState();
	const { status } = useOnlineStatus();
	const [loading, setLoading] = React.useState(false);
	const t = useT();
	const orderData = useRecordField(order, (record) => record.payload);
	const orderID = orderData.id;
	const orderNumber = orderData.number;
	const defaultEmail = orderData.billing?.email ?? '';
	const canViewContactDetails = useUserCapabilities().caps.canViewCustomerDetails;

	// 'online-website-unavailable' counts as offline here: the device has a
	// network but the store cannot be reached, which fails exactly the same way.
	const isOffline = localOnly || status !== 'online-website-available';
	/**
	 * Sent or queued is the dialog's job done; it closes itself (a merchant on 1.11.6
	 * found it open after every Send). A failure keeps it open, with the address
	 * still in the field, so the cashier can correct it and try again.
	 */
	const { close: closeDialog } = useDialog();

	/**
	 * Persist the send so it survives an app restart, and tell the cashier what
	 * that means. Returns false when there is no queue to write to (no store
	 * database yet), so the caller can fall back to surfacing the error.
	 */
	const queueEmail = React.useCallback(
		async (
			email: string,
			saveEmail: boolean,
			reason: string,
			failure?: EmailSendFailure
		): Promise<boolean> => {
			if (!storeDB || typeof orderID !== 'number') return false;
			try {
				await enqueueReceiptEmail(
					{
						orderId: orderID,
						orderNumber: typeof orderNumber === 'string' ? orderNumber : undefined,
						email,
						saveTo: saveEmail ? 'billing' : '',
						...(failure ? { failure } : {}),
					},
					{ storeDB, logger: queueLogger }
				);
				Toast.show({
					type: 'success',
					text1: t('receipt.email_queued'),
					text2: t('receipt.email_queued_detail'),
				});
				return true;
			} catch (error) {
				// A local database write, not a printing problem.
				queueLogger.error('Failed to queue receipt email', {
					code: ERROR_CODES.LOCAL_DB_WRITE_FAILED,
					context: {
						orderId: orderID,
						hasRecipient: email.length > 0,
						reason,
						error: getErrorMessage(error),
					},
				});
				return false;
			}
		},
		[orderID, orderNumber, storeDB, t]
	);

	const form = useForm<z.infer<typeof formSchema>>({
		resolver: zodResolver(
			(canViewContactDetails ? formSchema : onFileFormSchema) as never
		) as never,
		defaultValues: {
			email: defaultEmail,
			saveEmail: false,
		},
	});
	const typedEmail = useWatch({ control: form.control, name: 'email' }) ?? '';

	/**
	 *
	 */
	const handleSendEmail = React.useCallback(
		async ({ email, saveEmail: saveSwitch }: z.infer<typeof formSchema>) => {
			// A blank address (allowed only without contact details) has nothing to save.
			const saveEmail = saveSwitch && email !== '';
			setLoading(true);
			try {
				// Known-offline: skip the round trip that is guaranteed to fail and
				// go straight to the durable promise.
				// A queue write that already failed is reported once; the send below must
				// not try (and report) it a second time.
				let queueFailed = false;
				if (isOffline) {
					if (await queueEmail(email, saveEmail, 'offline')) return closeDialog();
					queueFailed = true;
				}

				try {
					// A blank address posts `{}`: the store sends to the email it holds.
					const { data } = await http.post(
						...receiptEmailPostRequest({
							orderId: orderID as number,
							email,
							saveTo: saveEmail ? 'billing' : '',
						})
					);
					if (data && data.success) {
						httpLogger.success(t('receipt.email_sent'), {
							showToast: true,
							context: {
								orderId: orderID,
								hasRecipient: email.length > 0,
							},
						});
						return closeDialog();
					}
					// A 200 that did not send is a refusal, not a transport failure.
					throw new Error(data?.message || t('receipt.email_not_sent'));
				} catch (error) {
					const failure = classifyEmailSendError(error);
					if (
						failure.kind === 'connectivity' &&
						!queueFailed &&
						(await queueEmail(email, saveEmail, 'send-failed', failure))
					) {
						return closeDialog();
					}
					// Nobody on file: ask for an address under the field, with the dialog still open.
					const noRecipient =
						failure.kind === 'permanent' && failure.code === ORDER_EMAIL_NO_RECIPIENT;
					if (noRecipient) {
						const message = t('receipt.email_no_recipient');
						form.setError('email', { message }, { shouldFocus: true });
					}
					const logLevel = noRecipient || isExpectedPreflightBlock(error) ? 'warn' : 'error';
					httpLogger[logLevel]('Failed to send receipt email', {
						showToast: !noRecipient,
						toast: { text2: failure.reason || undefined },
						code: ERROR_CODES.RECEIPT_DELIVERY_FAILED,
						context: {
							blockCode: failure.blockCode,
							orderId: orderID,
							hasRecipient: email.length > 0,
							status: failure.status,
							error: failure.reason,
							serverCode: failure.code,
						},
					});
				}
			} finally {
				setLoading(false);
			}
		},
		[closeDialog, form, http, isOffline, orderID, queueEmail, t]
	);

	/**
	 * Form submission handlers that include validation
	 */
	const sendEmail = form.handleSubmit(handleSendEmail);

	/**
	 *
	 */
	return (
		<>
			<DialogBody className="gap-4">
				<Form {...form}>
					<FormErrors />
					<VStack>
						<FormField
							control={form.control}
							name="email"
							render={({ field }) => (
								<FormInput
									label={t('receipt.email_address')}
									{...field}
									description={canViewContactDetails ? undefined : t('receipt.email_on_file_help')}
								/>
							)}
						/>
						<FormField
							control={form.control}
							name="saveEmail"
							render={({ field }) => (
								<FormSwitch
									label={t('receipt.save_email_to_billing_address')}
									{...field}
									// Nothing to save while the address is blank.
									disabled={
										!canViewContactDetails && typedEmail.trim() === '' ? true : field.disabled
									}
								/>
							)}
						/>
					</VStack>
				</Form>
				{isOffline ? (
					<Text testID="receipt-email-offline-notice" variant="help">
						{t('receipt.email_offline_notice')}
					</Text>
				) : null}
			</DialogBody>
			<DialogFooter
				close
				intent={{
					label: isOffline ? t('receipt.send_when_online') : t('receipt.send'),
					testID: 'receipt-email-send',
					onPress: () => void sendEmail(),
					loading,
				}}
			/>
		</>
	);
}
