/** @jest-environment jsdom */
import * as React from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';

import type { ClosureRow } from '@wcpos/query/register-session';

import { createTestT } from '../../../../../jest/translate';
import {
	type Correction,
	deriveSettled,
} from '../../../../services/register-session/settled-figures';
import { ClosureBody, ClosureHeading } from './closure-body';
import { ClosurePanel } from './closure-panel';

jest.mock('@wcpos/components/text', () => ({
	...jest.requireActual('@wcpos/components/text'),
	Text: ({
		children,
		testID,
		className,
	}: {
		children: React.ReactNode;
		testID?: string;
		className?: string;
	}) => (
		<span data-testid={testID} className={className}>
			{children}
		</span>
	),
}));
jest.mock('@wcpos/components/loader', () => ({ Loader: () => null }));
jest.mock('@wcpos/utils/open-external-url', () => ({ openExternalURL: jest.fn() }));
jest.mock('@wcpos/components/icon', () => ({ Icon: () => null }));
// The web View drops className, so the disc names its tone in the DOM.
jest.mock('@wcpos/components/tone-disc', () => ({
	ToneDisc: ({ tone }: { tone: string }) => <span data-testid="tone-disc" data-tone={tone} />,
}));
jest.mock('../../../../contexts/translations', () => ({ useT: () => createTestT() }));
jest.mock('@wcpos/query', () => ({
	useDocField: jest.requireActual('@wcpos/core-test/mock-use-doc-field').mockUseDocField,
}));
jest.mock('../../../../hooks/use-store-day', () => ({
	useViewedStore: () => ({ name: 'Shop' }),
}));
jest.mock('../../../../services/register/use-register-names', () => ({
	useRegisterNames: () => ({ r: 'Front till' }),
}));
jest.mock('../../../../services/register-session/use-closure-document-context', () => ({
	// The viewed store's context: store 3 is a 3-place (fils) store.
	useClosureDocumentContext: (storeId: number) => (storeId === 3 ? filsContext : context),
}));
jest.mock('../../receipt/receipt-body', () => ({ ReceiptBody: () => null }));
jest.mock('../../receipt/template-switcher', () => ({ TemplateSwitcher: () => null }));
jest.mock('../../receipt/printer-switcher', () => ({ PrinterSwitcher: () => null }));

jest.mock('../../../../contexts/app-state', () => ({ useStoreSession: () => ({ storeDB: {} }) }));
jest.mock('../../hooks/use-rest-http-client', () => ({ useRestHttpClient: () => ({}) }));
jest.mock('../../receipt/use-receipt-document', () => ({ useReceiptDocument: () => doc }));
jest.mock('./recount-sheet', () => ({ RecountSheet: () => null }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
jest.mock('@wcpos/components/lib/device', () => ({
	...jest.requireActual('@wcpos/components/lib/device'),
	useIsPhone: () => false,
}));

const context = {
	store: { name: 'Shop' },
	currency: 'USD',
	timezone: 'Asia/Tokyo',
	locale: 'en-US',
	printedAt: '2026-09-11T18:00:00Z',
	i18n: {},
	formatMoney: (value: string) => `$${Number(value).toFixed(2)}`,
};
// A 3-place store (KWD): one fil is 0.001, which a 2-place count rounds away.
const filsContext = {
	...context,
	store: { name: 'Souq', price_num_decimals: 3 },
	currency: 'KWD',
	formatMoney: (value: string) => `KD ${Number(value).toFixed(3)}`,
};
const row: ClosureRow = {
	id: 'c',
	session_id: 's',
	register_id: 'r',
	number: 4,
	printed_number: 8,
	server_number: 7,
	opened_at: '2026-09-11T00:00:00Z',
	closed_at: '2026-09-11T08:00:00Z',
	till_expected: { cash: '100' },
	expected: { cash: '100', card: '50', empty: '0' },
	counted: { cash: '99' },
	variance: { cash: '-1' },
	period_sales_total: '60',
	period_refunds_total: '0',
	perpetual_sales_total: '60',
	perpetual_refunds_total: '0',
	unsynced_count: 0,
	unsynced_total: '0',
	software_version: '',
	breakdowns: {
		opened_by_name: 'Opener',
		closed_by_name: 'Closer',
		opening_float: { counted: '80', expected: '70' },
		payment_methods: { cash: { sales: '30', refunds: '10' }, card: { name: 'Visa', sales: '50' } },
		movements: [
			{ id: 'in', type: 'paid_in', amount: '5', reason: 'Change' },
			{ id: 'out', type: 'paid_out', amount: '5', reason: 'Bank' },
			{ id: 'voided', type: 'paid_in', amount: '900', voided_by: 'v' },
			{ id: 'v', type: 'void', amount: '0' },
			{ id: 'ns', type: 'no_sale' },
		],
		transaction_count: 3,
		cashiers: [{ name: 'Opener' }, { name: 'Closer' }],
	},
	order_ids: [],
	movement_ids: [],
	print_count: 0,
	sync_status: 'synced',
	sync_attempts: 0,
};
const correction: Correction = {
	id: 1,
	type: 'recount',
	actor: { id: 1, name: 'Pat' },
	approver: null,
	created_at: '2026-09-11T18:00:00Z',
	reason: 'Found notes',
	figures: { counted: { cash: '105' } },
};
const doc = { receiptData: { closure: row } } as unknown as React.ComponentProps<
	typeof ClosureBody
>['doc'];

// Reading the frozen row rather than deriveSettled would show 99 / 100 / short in every case.
it.each([
	['103', '−$1.00', 'short', 'text-bad'],
	['104', '$0.00', 'Exact', 'text-foreground'],
	['105', '+$1.00', 'over', 'text-ok'],
])('shows settled cash and result tone for count %s', (counted, result, word, tone) => {
	const corrections: Correction[] = [
		{ ...correction, figures: { counted: { cash: counted } } },
		{ ...correction, id: 2, type: 'late_movement', figures: { cash_delta: '4' } },
	];
	render(
		<ClosureBody
			row={row}
			doc={doc}
			{...deriveSettled(row, corrections)}
			corrections={corrections}
			blind={false}
			context={context}
		/>
	);
	expect(screen.getByTestId('closure-figure-counted').textContent).toBe(`$${counted}.00`);
	expect(screen.getByTestId('closure-figure-expected').textContent).toBe('$104.00');
	expect(screen.getByTestId('closure-figure-result').textContent).toBe(result);
	expect(screen.getByTestId('closure-figure-result').parentElement?.textContent).toContain(
		`Variance · ${word}`
	);
	expect(screen.getByTestId('closure-figure-result').className).toContain(tone);
	expect(screen.getByTestId('closure-drawer').textContent).toContain('$104.00');
});

it('an exact closure leads with Variance · Exact in the default tone', () => {
	const exact = { ...row, counted: { cash: '100' } };
	render(
		<ClosureBody
			row={exact}
			doc={doc}
			{...deriveSettled(exact, [])}
			corrections={[]}
			blind={false}
			context={context}
		/>
	);
	const result = screen.getByTestId('closure-figure-result');
	expect(result.textContent).toBe('$0.00');
	expect(result.parentElement?.textContent).toContain('Variance · Exact');
	expect(result.className).toContain('text-foreground');
	expect(result.className).toContain('text-amt');
});

it('C4: the incomplete notice is visible to a blind cashier', () => {
	const marked = {
		...row,
		breakdowns: { ...row.breakdowns, incomplete: { reason: 'no_answer', final: true } },
	};
	render(
		<ClosureBody
			row={marked}
			doc={doc}
			{...deriveSettled(marked, [])}
			corrections={[]}
			blind
			context={context}
		/>
	);
	expect(screen.getByTestId('closure-incomplete').textContent).toContain(
		'The store did not confirm these figures.'
	);
});

// Blind mode must not reveal the expected drawer balance or variance in its ladder.
it('shows only the Counted tile and keeps blind ladder labels and counts without money', () => {
	render(
		<ClosureBody
			row={row}
			doc={doc}
			{...deriveSettled(row, [])}
			corrections={[]}
			blind
			context={context}
		/>
	);
	expect(screen.getByTestId('closure-figure-counted').textContent).toBe('$99.00');
	expect(screen.queryByTestId('closure-figure-expected')).toBeNull();
	expect(screen.queryByTestId('closure-figure-result')).toBeNull();
	const ladder = screen.getByTestId('closure-drawer');
	expect(ladder.textContent).not.toContain('$');
	expect(ladder.textContent).toContain('Cash sales');
	expect(within(ladder).getByText('1')).toBeTruthy();
});
it('draws a Corrections row from the cash tender’s corrections and none when absent', () => {
	const props = { doc, ...deriveSettled(row, []), corrections: [], blind: false, context };
	const { unmount } = render(<ClosureBody row={row} {...props} />);
	expect(screen.queryByTestId('closure-drawer-corrections')).toBeNull();
	unmount();
	const cash = { sales: '30', refunds: '10', corrections: '-10.0000' };
	const corrected = { ...row, breakdowns: { ...row.breakdowns, payment_methods: { cash } } };
	render(<ClosureBody row={corrected} {...props} />);
	expect(screen.getByTestId('closure-drawer-corrections').textContent).toBe('Corrections−$10.00');
});

// Float 80 + sales 30 − refunds 10 − correction 10 + in 5 − out 5 = the 90 the server stores.
const tenders = { cash: { method: 'cash', sales: '30', refunds: '10', corrections: '-10.0000' } };
it.each([tenders, Object.values(tenders)])(
	'the drawer lines of a corrected closure add up to expected, map or list',
	(payment_methods) => {
		const breakdowns = { ...row.breakdowns, payment_methods };
		const closed = { ...row, expected: { cash: '90' }, breakdowns };
		const props = { doc, context, corrections: [], blind: false, ...deriveSettled(closed, []) };
		render(<ClosureBody row={closed} {...props} />);
		const ladder = screen.getByTestId('closure-drawer').children;
		const lines = Array.from(ladder, (line) => String(line.textContent));
		const label = createTestT()('register.expected_in_drawer');
		const at = lines.findIndex((line) => line.startsWith(label));
		const signed = (line: string) =>
			Number(/−?\$[\d.]+$/.exec(line)?.[0].replace('−', '-').replaceAll('$', '') ?? 0);
		expect(lines.slice(0, at).reduce((sum, line) => sum + signed(line), 0)).toBe(90);
		expect(signed(lines[at])).toBe(90);
	}
);

// Confusing the signature with the opener, local time with store time, or numbering precedence is visible here.
it('names the closer in bold and the opener beside Float in the store zone', () => {
	const settled = deriveSettled(row, []);
	render(
		<>
			<ClosureHeading row={row} settled={settled.settled} blind={false} testID="heading" />
			<ClosureBody
				row={row}
				doc={doc}
				{...settled}
				corrections={[]}
				blind={false}
				context={context}
			/>
		</>
	);
	expect(screen.getByText('Closure 8')).toBeTruthy();
	expect(screen.getByText('Closer', { exact: true }).className).toContain('font-semibold');
	expect(screen.getByTestId('heading').textContent).toContain(
		'Shop · Front till · Fri 11 Sep 09:00–17:00 · Closer'
	);
	expect(screen.getByTestId('closure-drawer').textContent).toContain('opened 09:00 by Opener');
	expect(screen.getByTestId('closure-drawer').textContent).toContain('−$10.00');
	expect(screen.getByTestId('closure-drawer').textContent).not.toContain('$900.00');
	expect(screen.getByText('Visa')).toBeTruthy();
});

// Revert: leave the line off the heading, or show it for one number or a closure not filed yet.
it('#4482 D11: the heading names the store’s number under the one on the paper', () => {
	const heading = (closure: ClosureRow) => (
		<ClosureHeading row={closure} settled={closure} blind={false} />
	);
	const view = render(heading(row));
	expect(screen.getByText('Closure 8')).toBeTruthy();
	expect(screen.getByTestId('closure-printed-as').textContent).toBe('Closure #7 was printed as #8');
	view.rerender(heading({ ...row, number: 7, printed_number: null }));
	expect(screen.queryByTestId('closure-printed-as')).toBeNull();
	view.rerender(heading({ ...row, server_number: null, sync_status: 'pending' }));
	expect(screen.queryByTestId('closure-printed-as')).toBeNull();
});

// Revert: pass the row with its printed number, so the warning box repeats the heading's line.
it('#4482: the warning box leaves the paper’s number to the heading', () => {
	const props = { doc, ...deriveSettled(row, []), corrections: [], blind: false, context };
	const view = render(<ClosureBody row={row} {...props} />);
	expect(screen.queryByTestId('closure-incomplete')).toBeNull();
	const incomplete = { reason: 'no_answer', final: false };
	const marked = { ...row, breakdowns: { ...row.breakdowns, incomplete } };
	view.rerender(<ClosureBody row={marked} {...props} />);
	const box = screen.getByTestId('closure-incomplete').textContent;
	expect(box).toContain('The store has not confirmed these figures yet.');
	expect(box).not.toContain('was printed as');
});

it('keeps both dates when the session crosses midnight in the store zone', () => {
	render(
		<ClosureHeading
			row={{ ...row, closed_at: '2026-09-11T16:00:00Z' }}
			settled={row}
			blind
			testID="heading"
		/>
	);
	expect(screen.getByTestId('heading').textContent).toContain(
		'Sep 11, 2026 09:00 → Sep 12, 2026 01:00'
	);
	expect(screen.getByTestId('heading').textContent).toContain('Closer');
});

// A pushed closure must return within its host instead of creating a second modal.
it('returns through onBack without a Reports host or footer Close', () => {
	const back = jest.fn(),
		close = jest.fn();
	render(<ClosurePanel row={row} onClose={close} onBack={back} />);
	fireEvent.click(screen.getByTestId('closure-back'));
	expect(back).toHaveBeenCalledTimes(1);
	expect(close).not.toHaveBeenCalled();
	expect(screen.queryByTestId('closure-panel-close')).toBeNull();
	expect(screen.getByTestId('closure-panel-footer').textContent).not.toContain('Close');
});

// Revert: drop the late_refund label (the corrections list would show a blank heading).
it('names a late refund in the corrections list and settles it off expected cash', () => {
	const corrections: Correction[] = [
		{
			...correction,
			id: 7,
			type: 'late_refund',
			figures: { expected_delta: { cash: '-5' }, refunds_delta: '5' },
		},
	];
	const settled = deriveSettled(row, corrections);
	render(
		<ClosureBody
			row={row}
			doc={doc}
			{...settled}
			corrections={corrections}
			blind={false}
			context={context}
		/>
	);
	expect(screen.getByTestId('closure-correction-7').textContent).toContain('Late refund');
	expect(screen.getByTestId('closure-settled').textContent).toContain(
		'late sale, refund or movement'
	);
	expect(settled.touched.has('expected.cash')).toBe(true);
});
// A correction can introduce a tender absent from the frozen baseline.
it('lists a newly settled non-cash tender with its document label', () => {
	const corrections: Correction[] = [
		{ ...correction, type: 'late_sale', figures: { expected_delta: { voucher: '12' } } },
	];
	const withVoucher = {
		...row,
		breakdowns: { ...row.breakdowns, payment_methods: { voucher: { name: 'Gift voucher' } } },
	};
	render(
		<ClosureBody
			row={withVoucher}
			doc={doc}
			{...deriveSettled(row, corrections)}
			corrections={corrections}
			blind={false}
			context={context}
		/>
	);
	expect(screen.getByText('Gift voucher').parentElement?.textContent).toContain('$12.00');
});

it.each([true, false])(
	'shows the settled notice, which names the recorded result, only to a sighted cashier (blind=%s)',
	(blind) => {
		const corrections: Correction[] = [
			{
				id: 1,
				type: 'recount',
				created_at: '2026-09-11 18:00:00',
				actor: { id: 1, name: 'Pat' },
				approver: null,
				reason: 'Second count',
				figures: { counted: { cash: '111' } },
			},
		];
		render(
			<ClosureBody
				row={row}
				doc={doc}
				{...deriveSettled(row, corrections)}
				corrections={corrections}
				blind={blind}
				context={context}
			/>
		);
		if (blind) expect(screen.queryByTestId('closure-settled')).toBeNull();
		else expect(screen.getByTestId('closure-settled').textContent).toContain('Recorded $99.00');
	}
);

it.each([true, false])(
	'shows counted card variance only to a sighted cashier (blind=%s)',
	(blind) => {
		const counted = { ...row, counted: { ...row.counted, card: '48' } };
		render(
			<ClosureBody
				row={counted}
				doc={doc}
				{...deriveSettled(counted, [])}
				corrections={[]}
				blind={blind}
				context={context}
			/>
		);
		const tender = screen.getByTestId('closure-tender-counted-card');
		expect(tender.textContent).toContain('Visa · Counted');
		if (blind) expect(tender.textContent).not.toMatch(/short|over|Exact|−\$2\.00/);
		else expect(tender.textContent).toContain('−$2.00 short');
	}
);

// Omitting the reason check labels ordinary closes as carries; missing labels must not show undefined.
it.each([
	['Market', 'Carried to Market'],
	[undefined, 'Carried'],
])('names a carried destination in the heading: %s', (destination, label) => {
	const carried = {
		...row,
		reason: 'store_switch',
		breakdowns: { labels: { carried_to_store_name: destination } },
	};
	const view = render(<ClosureHeading row={carried} {...deriveSettled(carried, [])} blind />);
	expect(screen.getByTestId('closure-carried-badge').textContent).toBe(label);
	view.rerender(<ClosureHeading row={row} {...deriveSettled(row, [])} blind />);
	expect(screen.queryByTestId('closure-carried-badge')).toBeNull();
});

it('V1: shows the completed sale, items, discount and average in the session band', () => {
	const closed = {
		...row,
		period_sales_total: '0.5000',
		breakdowns: {
			transaction_count: 0,
			items_sold: '0',
			discounts: { count: 0, amount: '0.0000' },
			average_sale: '0.0000',
			tax_rates: {},
		},
	};
	const figures = {
		expected_delta: { cash: '0.5900' },
		sales_delta: '0.5900',
		sale_facts: {
			transaction_count: 1,
			items_sold: '1',
			discounts: { count: 1, amount: '0.2500' },
			tax_rates: {
				'1': { rate: 1, name: 'VAT 10%', net: '0.9900', tax: '0.1000', gross: '1.0900' },
			},
		},
	};
	const corrections: Correction[] = [{ ...correction, type: 'late_sale', figures }];
	render(
		<ClosureBody
			row={closed}
			doc={doc}
			{...deriveSettled(closed, corrections)}
			corrections={corrections}
			blind={false}
			context={context}
		/>
	);
	expect(screen.getByText('Sales').nextElementSibling?.textContent).toBe('1 · $1.09');
	expect(screen.getByText('Items sold').nextElementSibling?.textContent).toBe('1');
	expect(screen.getByText('Discounts').nextElementSibling?.textContent).toBe('1 · $0.25');
	expect(screen.getByText('Average sale').nextElementSibling?.textContent).toBe('$1.09');
});

it.each([false, true])('renders closure counters and note only when present: %s', (present) => {
	const enriched = {
		...row,
		breakdowns: {
			...row.breakdowns,
			...(present
				? {
						items_sold: '47.5',
						discounts: { count: 3, amount: '12.5000' },
						average_sale: '20.0000',
						drawer_openings: 2,
						variance_note: 'Found notes',
					}
				: {}),
		},
	};
	render(
		<ClosureBody
			row={enriched}
			settled={deriveSettled(enriched, []).settled}
			doc={doc}
			touched={new Set()}
			corrections={[]}
			blind={false}
			context={context}
		/>
	);
	for (const label of ['Items sold', 'Discounts', 'Average sale', 'Drawer openings'])
		expect(!!screen.queryByText(label)).toBe(present);
	expect(screen.queryByTestId('closure-variance-note')?.textContent ?? null).toBe(
		present ? 'Note · Found notes' : null
	);
	if (present) {
		expect(screen.getByText('47.5')).toBeTruthy();
		expect(screen.getByText('3 · $12.50')).toBeTruthy();
		expect(screen.getByText('$20.00')).toBeTruthy();
		expect(screen.getByText('2')).toBeTruthy();
	}
});

// Revert: count the variance in 2 places, so one fil over reads Exact on a 3-place store.
it('counts the result in the store’s decimals: a fil over on a 3-place store is not exact', () => {
	const fils = { ...row, store_id: 3, counted: { cash: '100.001' } };
	render(
		<ClosureBody
			row={fils}
			doc={doc}
			{...deriveSettled(fils, [])}
			corrections={[]}
			blind={false}
			context={filsContext}
		/>
	);
	expect(screen.getByTestId('closure-figure-result').textContent).toBe('+KD 0.001');
	expect(screen.getByTestId('closure-figure-result').parentElement?.textContent).toContain(
		'Variance · over'
	);
});

// Revert: the heading counts in 2 places, so one fil short wears the ok disc on a 3-place store.
it('tones the heading in the store’s decimals: a fil short on a 3-place store is bad', () => {
	const fils = { ...row, store_id: 3, counted: { cash: '99.999' } };
	render(<ClosureHeading row={fils} {...deriveSettled(fils, [])} blind={false} />);
	expect(screen.getByTestId('tone-disc').dataset.tone).toBe('bad');
});

// Pins the figure the detail shows: the SETTLED result. The recorded row is a dollar short; the
// recount settles it a dollar over, and the heading and the hero say so.
it('the detail shows the SETTLED result, never the recorded one', () => {
	const corrections = [correction];
	render(<ClosureHeading row={row} {...deriveSettled(row, corrections)} blind={false} />);
	expect(screen.getByTestId('tone-disc').dataset.tone).toBe('ok');
	render(
		<ClosureBody
			row={row}
			doc={doc}
			{...deriveSettled(row, corrections)}
			corrections={corrections}
			blind={false}
			context={context}
		/>
	);
	expect(screen.getByTestId('closure-figure-result').textContent).toBe('+$5.00');
	expect(screen.getByTestId('closure-settled').textContent).toContain('−$1.00 short');
});
