import * as React from 'react';

import { render } from '@testing-library/react';

import { Trigger as NativeTrigger, Trigger as WebTrigger } from './trigger';

/**
 * Both trigger adapters light an open trigger's border; an invalid field's box keeps its red
 * border while its list is open (`field-box` line 6). The adapters' rendered element is
 * recorded, since react-native-web drops `className` from the DOM.
 */
const mockRoot = { open: true, onOpenChange: jest.fn() };
const mockRendered: { className?: string }[] = [];
const mockRecord = (props: { className?: string }) => {
	mockRendered.push(props);
	return null;
};
jest.mock('@rn-primitives/select', () => ({
	useRootContext: () => mockRoot,
	Trigger: (p: object) => mockRecord(p),
}));
jest.mock('@radix-ui/react-select', () => ({
	Trigger: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@rn-primitives/slot', () => ({ Slot: (p: object) => mockRecord(p) }));
jest.mock('react-native', () => ({
	...jest.requireActual('react-native'),
	Pressable: (p: object) => mockRecord(p),
}));

const lastClasses = () => (mockRendered.at(-1)?.className ?? '').split(/\s+/);

describe.each([
	['native', NativeTrigger],
	['web', WebTrigger],
] as const)('the %s select trigger, open', (_platform, Trigger) => {
	beforeEach(() => {
		mockRendered.length = 0;
	});

	it('keeps an invalid box red', () => {
		render(<Trigger className="border-bad border" aria-invalid />);
		expect(lastClasses()).toContain('border-bad');
		expect(lastClasses()).not.toContain('border-ring');
	});

	it('lights a valid box with the ring colour', () => {
		render(<Trigger className="border-chip-border" />);
		expect(lastClasses()).toContain('border-ring');
	});
});
