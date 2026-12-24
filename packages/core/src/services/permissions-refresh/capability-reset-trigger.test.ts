import { type CapabilityResetPlan, createCapabilityResetTrigger } from './capability-reset-trigger';

import type { CapabilityResets } from '../../contexts/permissions/capability-resets';

const resets: CapabilityResets = {
	cap_a: { targets: ['products'], withheld: ['secret_a'] },
	cap_b: { targets: ['orders'] },
};

const snapshot = (a: boolean, b: boolean) =>
	new Map([
		['cap_a', a],
		['cap_b', b],
	]);
const ALL = snapshot(true, true);

type Deferred = { resolve: () => void; reject: (error: Error) => void };

function setup(options: { holds?: (collection: string, field: string) => boolean } = {}) {
	const pending: Deferred[] = [];
	const plans: CapabilityResetPlan[] = [];
	let manual = false;
	const reset = jest.fn((plan: CapabilityResetPlan) => {
		plans.push(plan);
		if (!manual) return Promise.resolve();
		return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
	});
	const holds = jest.fn(async (collection: string, field: string) =>
		Boolean(options.holds?.(collection, field))
	);
	const logger = { warn: jest.fn() };
	const trigger = createCapabilityResetTrigger({ resets, reset, holds, logger, ...contactDeps() });
	return {
		trigger: { ...trigger, observe: (held?: Map<string, boolean>) => trigger.observe(held, true) },
		reset,
		holds,
		logger,
		plans,
		/** Make the next resets wait for the test to settle them. */
		hold: () => {
			manual = true;
		},
		settle: async (error?: Error) => {
			// Let the run reach its reset call before settling it.
			await flush();
			const next = pending.shift()!;
			if (error) next.reject(error);
			else next.resolve();
			await flush();
		},
	};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const plain = (plan: CapabilityResetPlan) => ({
	targets: [...plan.targets].sort(),
	withheld: [...plan.withheld].sort(),
});

function contactDeps() {
	return {
		contacts: {
			start: jest.fn(async () => {}),
			stop: jest.fn(async () => {}),
			remember: jest.fn(async () => {}),
		},
		marks: {
			mark: jest.fn(async () => {}),
			unmark: jest.fn(async () => {}),
			has: jest.fn(async () => false),
		},
	};
}

describe('clearedInPlace', () => {
	const held = new Map([['cap_c', true]]);
	const absent = new Map([['cap_c', false]]);
	function create(extra: CapabilityResets = {}) {
		const deps = {
			...contactDeps(),
			reset: jest.fn(async (_plan: CapabilityResetPlan) => {}),
			holds: jest.fn(async () => true),
			logger: { warn: jest.fn() },
		};
		const trigger = createCapabilityResetTrigger({
			...deps,
			resets: { ...extra, cap_c: { targets: ['customers'], clearedInPlace: true } },
		});
		return { ...deps, ...trigger };
	}

	it.each([true, false])(
		'T1 remembers between stop and reset only on loss (confirmed %s)',
		async (confirmed) => {
			const t = create();
			t.observe(held, true);
			await t.idle();
			t.contacts.stop.mockClear();
			t.observe(absent, confirmed);
			await t.idle();
			expect(t.contacts.remember).toHaveBeenCalledTimes(1);
			const [call] = t.contacts.remember.mock.invocationCallOrder;
			expect(t.contacts.stop.mock.invocationCallOrder.at(-1)).toBeLessThan(call);
			expect(call).toBeLessThan(t.reset.mock.invocationCallOrder[0]);
			t.observe(held, true);
			await t.idle();
			expect(t.contacts.remember).toHaveBeenCalledTimes(1);
		}
	);

	it('T2 remembers before an ordinary loss resets orders while contacts are withheld', async () => {
		const t = create({ cap_b: resets.cap_b });
		t.observe(new Map(absent).set('cap_b', true), true);
		await t.idle();
		t.observe(new Map(absent).set('cap_b', false), true);
		await t.idle();
		expect(t.contacts.remember).toHaveBeenCalledTimes(1);
		expect(t.contacts.remember.mock.invocationCallOrder[0]).toBeLessThan(
			t.reset.mock.invocationCallOrder[0]
		);
	});

	it('E3 stops on unknown or unconfirmed and restarts only on a new confirmed snapshot', async () => {
		const t = create();
		for (const confirmed of [false, true, true, false, true]) {
			t.observe(absent, confirmed);
			await t.idle();
		}
		expect(t.contacts.start).toHaveBeenCalledTimes(2);
		expect(t.contacts.stop).toHaveBeenCalledTimes(2);
		expect(t.marks.mark).toHaveBeenCalledTimes(4);
		expect(t.marks.mark.mock.invocationCallOrder[1]).toBeLessThan(
			t.contacts.start.mock.invocationCallOrder[0]
		);
		t.observe(undefined, true);
		await t.idle();
		expect(t.contacts.stop).toHaveBeenCalledTimes(3);
		t.observe(absent, true);
		await t.idle();
		expect(t.contacts.start).toHaveBeenCalledTimes(3);
		expect(t.holds).not.toHaveBeenCalled();
		expect(t.reset).not.toHaveBeenCalled();
		t.dispose();
		expect(t.contacts.stop).toHaveBeenCalledTimes(4);
	});

	it('E3 clearing confirmation during a mark check prevents an offline reset', async () => {
		const t = create();
		t.marks.has.mockImplementationOnce(async () => {
			t.observe(held, false);
			return true;
		});
		t.observe(held, true);
		await t.idle();
		expect(t.reset).not.toHaveBeenCalled();
		expect(t.marks.unmark).not.toHaveBeenCalled();
	});

	it('E3 clearing confirmation before marking finishes prevents a late start', async () => {
		const t = create();
		t.marks.mark.mockImplementationOnce(async () => t.observe(absent, false));
		t.observe(absent, true);
		await t.idle();
		expect(t.contacts.start).not.toHaveBeenCalled();
	});

	it('E5 a failed mark prevents a reset and deletion and keeps the baseline', async () => {
		const t = create();
		t.observe(held, true);
		await t.idle();
		t.marks.mark.mockRejectedValueOnce(new Error('storage'));
		t.observe(absent, false);
		await t.idle();
		expect(t.logger.warn).toHaveBeenCalled();
		expect(t.reset).not.toHaveBeenCalled();
		expect(t.contacts.start).not.toHaveBeenCalled();
		t.observe(absent, true);
		await t.idle();
		expect(t.reset).toHaveBeenCalledWith({ targets: ['customers'], withheld: new Set() });
	});

	it('E5 stops before a reset and starts clearing even if the loss reset fails', async () => {
		const t = create();
		t.observe(held, true);
		await t.idle();
		t.contacts.stop.mockClear();
		t.reset.mockRejectedValueOnce(new Error('offline'));
		t.observe(absent, true);
		await t.idle();
		expect(t.contacts.stop.mock.invocationCallOrder[0]).toBeLessThan(
			t.reset.mock.invocationCallOrder[0]
		);
		expect(t.contacts.start).toHaveBeenCalledTimes(1);
		expect(t.marks.unmark).not.toHaveBeenCalled();
	});
});

it('trigger: first snapshot is the baseline, not a flip', async () => {
	const t = setup();
	t.trigger.observe(snapshot(true, false));
	await t.trigger.idle();
	expect(t.reset).not.toHaveBeenCalled();
});

it('trigger: an equal snapshot does not reset', async () => {
	const t = setup();
	t.trigger.observe(ALL);
	t.trigger.observe(snapshot(true, true));
	await t.trigger.idle();
	expect(t.reset).not.toHaveBeenCalled();
});

it("trigger: flip loss resets the row's collections", async () => {
	const t = setup();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	t.trigger.observe(snapshot(false, true));
	await t.trigger.idle();
	expect(t.plans.map(plain)).toEqual([{ targets: ['products'], withheld: ['secret_a'] }]);
	expect(t.reset).toHaveBeenCalledTimes(1);
});

it("trigger: flip gain resets the row's collections", async () => {
	const t = setup();
	t.trigger.observe(snapshot(true, false));
	await t.trigger.idle();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	expect(t.plans.map(plain)).toEqual([{ targets: ['orders'], withheld: [] }]);
});

it('trigger: two rows flipping together reset the union once', async () => {
	const t = setup();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	t.trigger.observe(snapshot(false, false));
	await t.trigger.idle();
	expect(t.plans.map(plain)).toEqual([{ targets: ['orders', 'products'], withheld: ['secret_a'] }]);
});

it('trigger: withheld is the union of every row not held, not only the flipped one', async () => {
	const t = setup();
	t.trigger.observe(snapshot(false, true));
	await t.trigger.idle();
	t.trigger.observe(snapshot(false, false));
	await t.trigger.idle();
	// Only cap_b flipped, but cap_a is still not held, so its key stays out of restored work.
	expect(t.plans.map(plain)).toEqual([{ targets: ['orders'], withheld: ['secret_a'] }]);
});

it('trigger: a failed read (undefined) does not reset and keeps the baseline', async () => {
	const t = setup();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	t.trigger.observe(undefined);
	await t.trigger.idle();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	expect(t.reset).not.toHaveBeenCalled();
});

it('trigger: a successful read after a failed one compares with the last good baseline', async () => {
	const t = setup();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	t.trigger.observe(undefined);
	t.trigger.observe(snapshot(false, true));
	await t.trigger.idle();
	expect(t.plans.map(plain)).toEqual([{ targets: ['products'], withheld: ['secret_a'] }]);
});

it('trigger: two flips during a reset queue exactly one follow-up', async () => {
	const t = setup();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	t.hold();
	t.trigger.observe(snapshot(false, true));
	await flush();
	t.trigger.observe(snapshot(false, false));
	t.trigger.observe(snapshot(true, false));
	await t.settle();
	expect(t.reset).toHaveBeenCalledTimes(2);
	await t.settle();
	await t.trigger.idle();
	expect(t.reset).toHaveBeenCalledTimes(2);
	// The follow-up diffs the new baseline (false, true) against the latest snapshot.
	expect(t.plans.map(plain)[1]).toEqual({ targets: ['orders', 'products'], withheld: [] });
});

it('trigger: a flip and back during a reset queues nothing', async () => {
	const t = setup();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	t.hold();
	t.trigger.observe(snapshot(false, true));
	await flush();
	t.trigger.observe(ALL);
	t.trigger.observe(snapshot(false, true));
	await t.settle();
	await t.trigger.idle();
	expect(t.reset).toHaveBeenCalledTimes(1);
});

it('trigger: a failed reset keeps the old baseline and retries on the next change', async () => {
	const t = setup();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	t.hold();
	t.trigger.observe(snapshot(false, true));
	await t.settle(new Error('offline'));
	await t.trigger.idle();
	expect(t.logger.warn).toHaveBeenCalledWith(
		expect.stringContaining('Capability reset failed'),
		expect.objectContaining({
			context: expect.objectContaining({ capabilities: ['cap_a'], error: 'offline' }),
		})
	);
	// The next change still diffs against the old baseline: cap_a is retried with cap_b.
	t.trigger.observe(snapshot(false, false));
	await t.settle();
	await t.trigger.idle();
	expect(t.plans.map(plain)).toEqual([
		{ targets: ['products'], withheld: ['secret_a'] },
		{ targets: ['orders', 'products'], withheld: ['secret_a'] },
	]);
});

it('trigger: a cashier with every permission sees no change', async () => {
	const t = setup({ holds: () => true });
	t.trigger.observe(ALL);
	await t.trigger.idle();
	for (let read = 0; read < 3; read++) {
		t.trigger.observe(snapshot(true, true));
		await t.trigger.idle();
	}
	expect(t.reset).not.toHaveBeenCalled();
	expect(t.holds).not.toHaveBeenCalled();
});

it('trigger: reconcile at baseline resets a not-held row whose data still carries a withheld key', async () => {
	const t = setup({ holds: (collection) => collection === 'variations' });
	t.trigger.observe(snapshot(false, true));
	await t.trigger.idle();
	expect(t.holds).toHaveBeenCalledWith('products', 'secret_a');
	expect(t.holds).toHaveBeenCalledWith('variations', 'secret_a');
	expect(t.plans.map(plain)).toEqual([{ targets: ['products'], withheld: ['secret_a'] }]);
	expect(t.reset).toHaveBeenCalledTimes(1);
});

it('trigger: reconcile at baseline does nothing when the data carries no withheld key', async () => {
	const t = setup({ holds: () => false });
	t.trigger.observe(snapshot(false, true));
	await t.trigger.idle();
	expect(t.holds).toHaveBeenCalled();
	expect(t.reset).not.toHaveBeenCalled();
});

it('trigger: reconcile never runs for held rows or rows without withheld keys', async () => {
	const t = setup({ holds: () => true });
	// cap_a held; cap_b not held but withholds nothing.
	t.trigger.observe(snapshot(true, false));
	await t.trigger.idle();
	expect(t.holds).not.toHaveBeenCalled();
	expect(t.reset).not.toHaveBeenCalled();
});

it('trigger: nothing runs after dispose', async () => {
	const t = setup();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	t.hold();
	t.trigger.observe(snapshot(false, true));
	await flush();
	t.trigger.observe(snapshot(false, false));
	t.trigger.dispose();
	await t.settle();
	await t.trigger.idle();
	t.trigger.observe(ALL);
	await t.trigger.idle();
	expect(t.reset).toHaveBeenCalledTimes(1);
});
