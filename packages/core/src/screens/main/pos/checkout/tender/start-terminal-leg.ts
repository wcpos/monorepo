import { v4 as uuidv4 } from 'uuid';

import {
	type DeclaredValues,
	fromMinor,
	mintDevicePayment,
	mintServerPayment,
	type PaymentMethodDescriptor,
	type PaymentRow,
	type PaymentTransport,
} from '@wcpos/order-math';

import { getDriver } from '../../../../../services/payment-drivers/registry';
import { declaredValues, readerScopedFields } from './declared-fields';
import { deviceTransports, selectableReaders } from './tiles';

import type { TerminalPaymentsService } from '../../../../../services/terminal-payments';
import type { StampedSale } from '../commit-sale';
import type { RememberedReader } from './remembered-readers';

export interface TerminalLegPress {
	/** A device or server method: the hook routes only those two modes here. */
	method: PaymentMethodDescriptor;
	sale: StampedSale;
	/** The server id the press already checked: a terminal leg journals against a store order. */
	orderId: number;
	orderUuid: string;
	orderNumber: string | undefined;
	service: TerminalPaymentsService | null | undefined;
	deviceTransport: PaymentTransport | null;
	/** The server reader the cashier picked. */
	readerId: string | null;
	/** The cashier's ticks on the picked server reader's scoped checkboxes (MOTO). */
	readerFieldValues?: DeclaredValues;
	approval: { total: string; currency: string };
	currency: string;
	dp: number;
	cashierId: number;
	storeId: number | null;
	saveProvenance: (rowId: string) => Promise<void>;
	legPressed: (rowId: string) => void;
	/** Set before `begin`: the leg's first published state is already the cashier's own take. */
	intentRow: { current: string | null };
	t: (key: string, values?: Record<string, unknown>) => string;
}

/** A refusal is the line the cashier reads; a server leg also names the reader to remember. */
export type TerminalLegStart =
	| { kind: 'refused'; sentence: string }
	| { kind: 'started'; rowId: string; reader?: RememberedReader };

type BeginInput = Parameters<TerminalPaymentsService['begin']>[0];
type Prepared =
	| { kind: 'refused'; sentence: string }
	| {
			kind: 'minted';
			service: TerminalPaymentsService;
			minted: ReturnType<typeof mintDevicePayment> | ReturnType<typeof mintServerPayment>;
			input: (row: PaymentRow) => BeginInput;
			reader?: RememberedReader;
	  };

function prepareDevice(press: TerminalLegPress): Prepared {
	const { method, sale, service, deviceTransport, dp, t } = press;
	const liveDriver = getDriver(method.capture.provider);
	const status = liveDriver?.status$.get();
	if (
		!deviceTransport ||
		!liveDriver?.availability().available ||
		status?.connection !== 'connected' ||
		status.reader?.transport !== deviceTransport
	) {
		const sentence =
			status?.connection === 'connecting'
				? t('pos_checkout.reader_connecting')
				: t('pos_checkout.reader_disconnected');
		return { kind: 'refused', sentence };
	}
	if (!service) throw new Error('terminal_service_unavailable');
	const offline = sale.lane !== 'online';
	const reader = status.reader.id;
	const minted = mintDevicePayment({
		readerId: reader,
		registerId: sale.registerId,
		sessionId: sale.sessionId,
		method,
		transport: deviceTransport,
		recordedOffline: offline,
		orderId: press.orderId,
		amount: fromMinor(sale.amountMinor, dp),
		currency: press.currency,
		cashierId: press.cashierId,
		storeId: press.storeId,
		dp,
		now: () => new Date().toISOString(),
		uuid: uuidv4,
	});
	const input = (row: PaymentRow): BeginInput => ({
		dp,
		orderUuid: press.orderUuid,
		orderId: press.orderId,
		orderNumber: press.orderNumber ?? '',
		row,
		reader,
		method,
		transport: deviceTransport,
		offline,
		approval: press.approval,
		tipEligibleMinor:
			method.capabilities.tips === 'on_reader' &&
			deviceTransports(method).find((item) => item.transport === deviceTransport)?.tips ===
				'on_reader'
				? sale.amountMinor
				: null,
	});
	return { kind: 'minted', service, minted, input };
}

function prepareServer(press: TerminalLegPress): Prepared {
	const { method, sale, service, dp, t } = press;
	const reader = selectableReaders(method, service?.readersInUse(), press.orderUuid).readers.find(
		(reader) => reader.id === press.readerId
	);
	if (!reader || reader.inUseBy !== null) {
		const sentence = reader?.inUseBy
			? t('pos_checkout.reader_in_use', { number: reader.inUseBy })
			: t('pos_checkout.choose_a_terminal');
		return { kind: 'refused', sentence };
	}
	if (!service) throw new Error('terminal_service_unavailable');
	const minted = mintServerPayment({
		registerId: sale.registerId,
		sessionId: sale.sessionId,
		method,
		orderId: press.orderId,
		amount: fromMinor(sale.amountMinor, dp),
		currency: press.currency,
		cashierId: press.cashierId,
		storeId: press.storeId,
		dp,
		now: () => new Date().toISOString(),
		uuid: uuidv4,
	});
	const readerFields = readerScopedFields(method, reader.id);
	const readerValues = readerFields && declaredValues(readerFields, press.readerFieldValues ?? {});
	const input = (row: PaymentRow): BeginInput => ({
		dp,
		orderUuid: press.orderUuid,
		orderId: press.orderId,
		orderNumber: press.orderNumber ?? String(press.orderId),
		row,
		reader: reader.id,
		approval: press.approval,
		// Only a ticked box travels: an all-false body is still validated and could refuse a sale.
		...(readerValues && Object.values(readerValues).includes(true) ? { fields: readerValues } : {}),
	});
	return { kind: 'minted', service, minted, input, reader };
}

/**
 * One terminal leg's start, device or server: the reader check, the minted row, its provenance,
 * the frozen picks and `begin`. A thrown error is the press's to report.
 */
export async function startTerminalLeg(press: TerminalLegPress): Promise<TerminalLegStart> {
	const prepared =
		press.method.capture.mode === 'device' ? prepareDevice(press) : prepareServer(press);
	if (prepared.kind === 'refused') return prepared;
	const { minted, service, reader } = prepared;
	if (!minted.ok) throw new Error(minted.reason);
	await press.saveProvenance(minted.row.id);
	// A terminal leg clears the entry long before it settles: its picks freeze here.
	press.legPressed(minted.row.id);
	press.intentRow.current = minted.row.id;
	service.begin(prepared.input(minted.row));
	return { kind: 'started', rowId: minted.row.id, ...(reader && { reader }) };
}
