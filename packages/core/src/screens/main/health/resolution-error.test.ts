import { classifyResolutionError } from './resolution-error';

describe('classifyResolutionError', () => {
	it('recognises a change that is already resolved', () => {
		expect(
			classifyResolutionError(new Error('resolveConflict: terminal mutation "m-1" not found'))
		).toBe('already-resolved');
	});

	it('recognises a claim another window holds', () => {
		expect(
			classifyResolutionError(
				new Error('resolveConflict: another window is resolving "m-1" right now — try again')
			)
		).toBe('held-elsewhere');
	});

	it('recognises a Send again refused because another change to the record is being sent', () => {
		expect(
			classifyResolutionError(
				new Error(
					'requeue: another change to orders/o-1 is being sent right now — try again in a moment'
				)
			)
		).toBe('in-flight');
	});

	it('keeps anything else a real failure', () => {
		expect(classifyResolutionError(new Error('storage fault'))).toBe('failed');
	});
});
