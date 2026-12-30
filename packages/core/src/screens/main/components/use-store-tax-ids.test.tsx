/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { useForm } from 'react-hook-form';

import type { ReadonlyEngineRecord } from '@wcpos/query';

import { useStoreTaxIds } from './use-store-tax-ids';

type Ack = {
	type: 'write-acknowledged';
	collection: string;
	recordId: string;
	mutationId: string;
	currentRevision: string | null;
	refused?: { code: string; kept: boolean }[];
};
const mockListeners = new Set<(event: Ack) => void>();
const mockRuntime = {
	engine: {
		events: (listener: (event: Ack) => void) => {
			mockListeners.add(listener);
			return () => mockListeners.delete(listener);
		},
	},
};
jest.mock('@wcpos/query', () => ({ useQueryRuntime: () => mockRuntime }));

const REFUSED = [{ code: 'wcpos_tax_id_saved_elsewhere', kept: false }];
const typed = { type: 'eu_vat', value: 'DE111111111' };
const stored = { type: 'eu_vat', value: 'DE333333333' };
type TaxId = typeof typed;
type Values = { note: string; tax_ids: TaxId[] };

/** What the store of records holds; `getLatest` of any revision reads it, unless a test replaces it. */
let held: { payload: { tax_ids?: TaxId[] }; local: { pendingMutationIds: string[] } };
const revision = (getLatest: () => typeof held = () => held) =>
	({ uuid: 'customer-1', getLatest }) as unknown as ReadonlyEngineRecord<'customers'>;
const ack = (over: Partial<Ack> = {}): Ack => ({
	type: 'write-acknowledged',
	collection: 'customers',
	recordId: 'customer-1',
	mutationId: 'm1',
	currentRevision: 'r2',
	...over,
});
const emit = (event: Ack) =>
	act(async () => {
		for (const listener of [...mockListeners]) listener(event);
	});

const flush = jest.fn<Promise<boolean>, []>();
/** Holds the first flush open until the returned function is called. */
function holdFlush() {
	let release = () => {};
	flush.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(true))));
	return () => act(async () => release());
}

function mount(tax_ids: TaxId[] = [typed]) {
	const view = renderHook(
		({ record }) => {
			const form = useForm<Values>({ defaultValues: { note: '', tax_ids: [] } });
			useStoreTaxIds({ collection: 'customers', record, form, flush });
			return form;
		},
		{ initialProps: { record: revision() } }
	);
	const form = view.result.current;
	act(() => {
		form.setValue('note', 'typed');
		form.setValue('tax_ids', tax_ids);
	});
	const reset = jest.spyOn(form, 'reset');
	return { ...view, form, reset };
}

beforeEach(() => {
	mockListeners.clear();
	flush.mockReset().mockResolvedValue(true);
	held = { payload: { tax_ids: [stored] }, local: { pendingMutationIds: [] } };
});

it('R1 a refused ack shows the tax IDs the record holds and keeps another field’s typed text', async () => {
	const { form } = mount();
	await emit(ack({ refused: REFUSED }));
	expect(form.getValues()).toEqual({ note: 'typed', tax_ids: [stored] });
});

it('R2 a row the cashier removed and the store kept is back', async () => {
	const { form } = mount([]);
	await emit(ack({ refused: REFUSED }));
	expect(form.getValues('tax_ids')).toEqual([stored]);
});

it('R3 a record without tax IDs leaves the form with none', async () => {
	held.payload = {};
	const { form } = mount();
	await emit(ack({ refused: REFUSED }));
	expect(form.getValues('tax_ids')).toEqual([]);
});

it.each<[string, Partial<Ack>]>([
	['another record', { recordId: 'customer-2', refused: REFUSED }],
	['another collection', { collection: 'orders', refused: REFUSED }],
	['another code', { refused: [{ code: 'wcpos_tax_not_permitted', kept: false }] }],
	['no refusal', {}],
])('R4 an ack with %s neither flushes nor resets', async (_name, over) => {
	const { form, reset } = mount();
	await emit(ack(over));
	expect(flush).not.toHaveBeenCalled();
	expect(reset).not.toHaveBeenCalled();
	expect(form.getValues('tax_ids')).toEqual([typed]);
});

it('R5 a newer edit still queued: the plain ack that ends the queue resets, once', async () => {
	held.payload = { tax_ids: [typed] };
	held.local.pendingMutationIds = ['m2'];
	const { form, reset } = mount();
	await emit(ack({ refused: REFUSED }));
	expect(reset).not.toHaveBeenCalled();
	held = { payload: { tax_ids: [stored] }, local: { pendingMutationIds: [] } };
	await emit(ack({ mutationId: 'm2' }));
	expect(reset).toHaveBeenCalledTimes(1);
	expect(form.getValues('tax_ids')).toEqual([stored]);
	await emit(ack({ mutationId: 'm3' }));
	expect(reset).toHaveBeenCalledTimes(1);
});

it('R6 flushes first, and resets to what the record holds after the flush', async () => {
	held.payload = { tax_ids: [typed] };
	const { form, reset } = mount();
	const release = holdFlush();
	await emit(ack({ refused: REFUSED }));
	expect(flush).toHaveBeenCalledTimes(1);
	expect(reset).not.toHaveBeenCalled();
	held = { ...held, payload: { tax_ids: [stored] } };
	await release();
	expect(reset).toHaveBeenCalledTimes(1);
	expect(form.getValues('tax_ids')).toEqual([stored]);
	// The second flush starts a write typed meanwhile, before the reset would cancel it.
	expect(flush).toHaveBeenCalledTimes(2);
	expect(flush.mock.invocationCallOrder[1]).toBeLessThan(reset.mock.invocationCallOrder[0]);
});

it('R7 a newer revision of the record during the flush: the reset still happens, from that one', async () => {
	const { form, reset, rerender } = mount();
	const release = holdFlush();
	await emit(ack({ refused: REFUSED }));
	const newer = { type: 'eu_vat', value: 'DE444444444' };
	rerender({ record: revision(() => ({ ...held, payload: { tax_ids: [newer] } })) });
	await release();
	expect(reset).toHaveBeenCalledTimes(1);
	expect(form.getValues('tax_ids')).toEqual([newer]);
});

it('R8 unmounted during the flush: no reset, and nothing listens any more', async () => {
	const { reset, unmount } = mount();
	const release = holdFlush();
	await emit(ack({ refused: REFUSED }));
	unmount();
	expect(mockListeners.size).toBe(0);
	await release();
	expect(reset).not.toHaveBeenCalled();
});
