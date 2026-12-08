import type { DeclaredComponent, DeclaredFields, PaymentMethodDescriptor } from '@wcpos/order-math';

import {
	declaredValues,
	destinationOf,
	firstMissingRequired,
	prefillValues,
	readerScopedFields,
} from './declared-fields';
import { method as deviceMethod } from '../payments/device/fixtures.test-utils';

const fields: DeclaredFields = {
	schema: 1,
	verb: { kind: 'send', label: 'Send invoice' },
	components: [
		{ component: 'note', text: 'An email will be sent.' },
		{
			component: 'field',
			id: 'email',
			input: 'email',
			label: 'Email address',
			required: true,
			default: '',
			prefill: 'order.billing.email',
		},
		{
			component: 'field',
			id: 'phone',
			input: 'tel',
			label: 'Phone',
			required: false,
			default: '000',
			prefill: 'customer.phone',
		},
		{ component: 'checkbox', id: 'save', label: 'Save', default: true, prefill: null },
		{
			component: 'select',
			id: 'when',
			label: 'When',
			required: true,
			default: 'now',
			options: [
				{ value: 'now', label: 'Now' },
				{ value: 'later', label: 'Later' },
			],
		},
		{ component: 'hologram', id: 'h', label: 'Future' },
	],
};

describe('prefillValues', () => {
	it('fills from the named source when it is non-empty, else the default', () => {
		expect(prefillValues(fields, { billingEmail: 'a@b.c', customerPhone: '  ' })).toEqual({
			email: 'a@b.c',
			phone: '000',
			save: true,
			when: 'now',
		});
	});
	it('ignores an unknown prefill key and a component this build does not know', () => {
		const odd: DeclaredFields = {
			...fields,
			components: [
				{
					component: 'field',
					id: 'ref',
					input: 'text',
					label: 'Ref',
					required: false,
					default: 'x',
					prefill: 'order.customer_note',
				},
			],
		};
		expect(prefillValues(odd, { billingEmail: 'a@b.c' })).toEqual({ ref: 'x' });
	});
});

describe('firstMissingRequired', () => {
	it('names the first required field or select without a value, never a checkbox', () => {
		expect(firstMissingRequired(fields, { email: ' ', when: 'now' })?.id).toBe('email');
		expect(firstMissingRequired(fields, { email: 'a@b.c', when: '' })?.id).toBe('when');
		expect(firstMissingRequired(fields, { email: 'a@b.c', when: 'later' })).toBeNull();
	});
});

describe('destinationOf', () => {
	it('is the first declared email or tel field, as the store reads it, never a text field', () => {
		expect(destinationOf(fields, { email: ' a@b.c ', phone: '555' })).toBe('a@b.c');
		expect(destinationOf(fields, { email: '', phone: '555' })).toBeNull();
		const textFirst: DeclaredFields = {
			...fields,
			components: [
				{
					component: 'field',
					id: 'ref',
					input: 'text',
					label: 'Ref',
					required: false,
					default: '',
					prefill: null,
				},
				{
					component: 'field',
					id: 'tel',
					input: 'tel',
					label: 'Tel',
					required: false,
					default: '',
					prefill: null,
				},
			],
		};
		expect(destinationOf(textFirst, { ref: 'PO-1', tel: '555' })).toBe('555');
	});
});

describe('declaredValues', () => {
	it('posts only declared ids, coercing the checkbox to a boolean', () => {
		expect(
			declaredValues(fields, { email: 'a@b.c', when: 'now', save: undefined as never, stale: 'x' })
		).toEqual({ email: 'a@b.c', when: 'now', save: false });
	});
});

describe('readerScopedFields', () => {
	const moto: DeclaredComponent = {
		component: 'checkbox',
		id: 'moto',
		label: 'Phone order (MOTO)',
		default: false,
		prefill: null,
		scope: 'reader',
	};
	const readerFields: DeclaredFields = {
		schema: 1,
		verb: { kind: 'take', label: 'Take' },
		components: [moto],
	};
	const readers = [
		{ id: 'r1', label: 'Front', status: 'online', default: true, fields: ['moto'] },
		{ id: 'r2', label: 'Back', status: 'online', default: false },
	];
	const hardware = { discovery: 'server', readers, default_reader: 'r1', lock_to_default: false };
	const terminal: PaymentMethodDescriptor = {
		...deviceMethod,
		id: 'stripe_terminal',
		capture: { mode: 'server', provider: 'stripe', hardware, webview_available: false },
		fields: readerFields,
	};

	it('the selected reader’s listed checkbox is returned', () => {
		expect(readerScopedFields(terminal, 'r1')).toEqual(readerFields);
	});
	it('a reader with no fields shows nothing', () => {
		expect(readerScopedFields(terminal, 'r2')).toBeNull();
	});
	it('an older store shows nothing new', () => {
		const { scope: _scope, ...unscoped } = moto as Extract<
			DeclaredComponent,
			{ component: 'checkbox' }
		>;
		const older: PaymentMethodDescriptor = {
			...terminal,
			capture: {
				...terminal.capture,
				hardware: { ...hardware, readers: readers.map(({ fields: _fields, ...rest }) => rest) },
			},
			fields: { ...readerFields, components: [unscoped] },
		};
		for (const id of ['r1', 'r2', null]) expect(readerScopedFields(older, id)).toBeNull();
	});
	it('only reader-scoped checkboxes are kept', () => {
		const mixed: PaymentMethodDescriptor = {
			...terminal,
			capture: {
				...terminal.capture,
				hardware: {
					...hardware,
					readers: [{ ...readers[0], fields: ['moto', 'ref', 'order_box', 'plain'] }],
				},
			},
			fields: {
				...readerFields,
				components: [
					{
						component: 'field',
						id: 'ref',
						input: 'text',
						label: 'Ref',
						required: false,
						default: '',
						prefill: null,
						scope: 'reader',
					} as DeclaredComponent,
					{ ...moto, id: 'order_box', scope: 'order' },
					{ component: 'checkbox', id: 'plain', label: 'Plain', default: false, prefill: null },
					moto,
				],
			},
		};
		expect(readerScopedFields(mixed, 'r1')?.components).toEqual([moto]);
	});
	it('a gateway method or a gateway mode entry shows nothing', () => {
		expect(
			readerScopedFields({ ...terminal, capture: { ...terminal.capture, mode: 'gateway' } }, 'r1')
		).toBeNull();
		expect(
			readerScopedFields(
				{
					...terminal,
					capture: {
						...terminal.capture,
						modes: [
							{ mode: 'server', provider: 'stripe', hardware },
							{ mode: 'gateway', provider: 'stripe', hardware: null },
						],
					},
				},
				'r1'
			)
		).toBeNull();
	});
	it('a 1.3 mode entry’s readers are read', () => {
		const modal: PaymentMethodDescriptor = {
			...terminal,
			capture: {
				...terminal.capture,
				hardware: null,
				modes: [{ mode: 'server', provider: 'stripe', hardware }],
			},
		};
		expect(readerScopedFields(modal, 'r1')?.components).toEqual([moto]);
	});
	it('each reader gets only the checkboxes it lists', () => {
		const other: DeclaredComponent = { ...moto, id: 'other', label: 'Other' };
		const twoReaders = (fields: string[]): PaymentMethodDescriptor => ({
			...terminal,
			capture: {
				...terminal.capture,
				hardware: { ...hardware, readers: [{ ...readers[0], fields }] },
			},
			fields: { ...readerFields, components: [moto, other] },
		});
		expect(readerScopedFields(twoReaders(['moto']), 'r1')?.components).toEqual([moto]);
		expect(readerScopedFields(twoReaders(['other']), 'r1')?.components).toEqual([other]);
		expect(readerScopedFields(twoReaders(['unknown']), 'r1')).toBeNull();
	});
	it('a string reader.fields is not a list', () => {
		const stringy = {
			...terminal,
			capture: {
				...terminal.capture,
				hardware: { ...hardware, readers: [{ ...readers[0], fields: 'moto' }] },
			},
		} as unknown as PaymentMethodDescriptor;
		expect(readerScopedFields(stringy, 'r1')).toBeNull();
	});
	it('non-array components give null, never throw', () => {
		const broken = {
			...terminal,
			fields: { ...readerFields, components: { moto } },
		} as unknown as PaymentMethodDescriptor;
		expect(readerScopedFields(broken, 'r1')).toBeNull();
	});
});
