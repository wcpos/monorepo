import { fieldBox } from './index';

const BOX = ['h-ctl', 'rounded-field', 'text-foreground', 'text-base'];
// The resting outline is the theme's (0 px in Bold money); a state that must be seen keeps its own
// 1 px border, and tailwind-merge lets the later width win (Codex on #3139).
const THEME_WIDTH = 'border-[length:var(--shape-ctl-border)]';
const SEEN = 'border';
const PLACEHOLDER = 'placeholder:text-muted-foreground';
// react-native-web's `::placeholder` rule reads this variable (ledger line 5).
const PLACEHOLDER_VAR = '[--placeholderTextColor:var(--color-muted-foreground)]';
const RING = ['border-ring', 'web:ring-1', 'web:ring-ring'];
const DIM = ['opacity-45', 'web:cursor-not-allowed'];
const MARK = ['border-attention', 'bg-attention/15'];

type Look = NonNullable<Parameters<typeof fieldBox>[0]>;
const INVALID_RING = ['web:ring-1', 'web:ring-bad'];

/** Every state draws the one box; each adds only its own mark and none of the others'. */
const MATRIX: [string, Look, { has: string[]; not: string[] }][] = [
	[
		'rest',
		{},
		{
			has: ['border-chip-border', THEME_WIDTH],
			not: [...RING, ...DIM, ...MARK, 'border-bad', SEEN],
		},
	],
	[
		'open',
		{ open: true },
		{
			has: [...RING, SEEN],
			not: ['border-chip-border', THEME_WIDTH, ...DIM, ...MARK, 'border-bad'],
		},
	],
	[
		'disabled',
		{ disabled: true },
		{
			has: ['border-chip-border', THEME_WIDTH, ...DIM],
			not: [...RING, ...MARK, 'border-bad', SEEN],
		},
	],
	[
		'invalid',
		{ invalid: true },
		{
			has: ['border-bad', SEEN],
			not: ['border-chip-border', THEME_WIDTH, ...RING, ...INVALID_RING, ...DIM, ...MARK],
		},
	],
	[
		'invalid and focused: the one ring, in red, so focus still shows',
		{ invalid: true, open: true },
		{
			has: ['border-bad', SEEN, ...INVALID_RING],
			not: ['border-chip-border', THEME_WIDTH, 'border-ring', 'web:ring-ring', ...DIM, ...MARK],
		},
	],
	[
		'invalid outranks the attention mark',
		{ invalid: true, tone: 'attention' },
		{ has: ['border-bad', SEEN], not: [...MARK, ...RING, ...DIM] },
	],
	[
		'disabled outranks every other state',
		{ disabled: true, invalid: true, open: true, tone: 'attention' },
		{ has: [...DIM, 'border-chip-border'], not: ['border-bad', ...RING, ...INVALID_RING, ...MARK] },
	],
	[
		'open outranks the attention mark',
		{ open: true, tone: 'attention' },
		{ has: [...RING, SEEN], not: [...MARK, 'border-bad'] },
	],
	[
		'attention',
		{ tone: 'attention' },
		{ has: [...MARK, SEEN], not: ['border-chip-border', THEME_WIDTH, 'bg-chip', ...RING, ...DIM] },
	],
];

describe('fieldBox', () => {
	it.each(MATRIX)('%s', (_name, look, { has, not }) => {
		const classes = fieldBox(look).split(/\s+/);
		expect(classes).toEqual(expect.arrayContaining([...BOX, PLACEHOLDER, PLACEHOLDER_VAR, ...has]));
		if (_name !== 'attention') expect(classes).toContain('bg-chip');
		for (const absent of not) expect(classes).not.toContain(absent);
	});

	it('grows from one control tall when multiline', () => {
		const classes = fieldBox({ multiline: true }).split(/\s+/);
		expect(classes).toContain('min-h-ctl');
		expect(classes).not.toContain('h-ctl');
	});

	it('stands tile tall for a figure without changing the rest of the box', () => {
		const classes = fieldBox({ figure: true }).split(/\s+/);
		expect(classes).toContain('h-tile');
		expect(classes).not.toContain('h-ctl');
		expect(classes).toEqual(
			expect.arrayContaining([
				'rounded-field',
				'text-foreground',
				'text-base',
				PLACEHOLDER,
				'bg-chip',
				'border-chip-border',
				THEME_WIDTH,
			])
		);
	});
});
