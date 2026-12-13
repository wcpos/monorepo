import * as React from 'react';

import * as SelectPrimitive from '@rn-primitives/select';

import { type InvalidAria } from '../field-box';
import { cn } from '../lib/utils';

function Trigger({ className, ...props }: SelectPrimitive.TriggerProps & InvalidAria) {
	const { open } = SelectPrimitive.useRootContext();
	// An invalid field keeps its red border while open (`field-box` line 6).
	const lit = open && !props['aria-invalid'] && 'border-ring';
	return <SelectPrimitive.Trigger {...props} className={cn(className, lit)} />;
}
export { Trigger };
