import { useForm } from 'react-hook-form';

import { Form, FormField, FormInput } from './index';

function Example({ refused }: { refused: boolean }) {
	// The refused story carries a real field error, so the field draws the Refused state the
	// way a failed validation does: the red box and the message, not a hard-coded line.
	const form = useForm({
		defaultValues: { name: refused ? '' : 'Canvas tote' },
		errors: refused ? { name: { type: 'required', message: 'Enter a product name' } } : undefined,
	});
	return (
		<Form {...form}>
			<FormField
				control={form.control}
				name="name"
				render={({ field }) => (
					<FormInput
						{...field}
						label="Product name"
						description={refused ? undefined : 'Printed on the receipt'}
						placeholder="Product name"
						testID="gallery-form-input"
					/>
				)}
			/>
		</Form>
	);
}
const examples = [
	{ id: 'field', refused: false },
	{ id: 'refused', refused: true },
];
export const stories = examples.map(({ id, refused }) => ({
	id,
	render: () => <Example refused={refused} />,
}));
