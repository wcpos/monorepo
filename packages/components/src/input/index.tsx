import * as React from 'react';
import {
	Pressable,
	TextInput as RNTextInput,
	type TextInputProps as RNTextInputProps,
	type TextInputInstance,
	View,
} from 'react-native';

import { useControllableState } from '@rn-primitives/hooks';

import { useMergedRef } from '@wcpos/hooks/use-merged-ref';

import { FieldBox, type InvalidAria } from '../field-box';
import { Icon, type IconName } from '../icon';
import { IconButton } from '../icon-button';
import { MAX_FONT_SCALE } from '../lib/scale';
import { cn } from '../lib/utils';
import { TextClassContext } from '../text/context';

interface InputContextValue {
	isFocused: boolean;
	setIsFocused: (focused: boolean) => void;
}

const InputContext = React.createContext<InputContextValue | undefined>(undefined);

function useInputContext() {
	const context = React.useContext(InputContext);
	if (!context) {
		throw new Error('TextField components must be used within a TextField.Root');
	}
	return context;
}

interface RootProps {
	figure?: boolean;
	children: React.ReactNode;
	className?: string;
	disabled?: boolean;
	/** A form's error on the field: the box draws it red. */
	invalid?: boolean;
}

function Root({ children, className, disabled = false, invalid, figure }: RootProps) {
	const [isFocused, setIsFocused] = React.useState(false);

	return (
		<InputContext.Provider value={{ isFocused, setIsFocused }}>
			<FieldBox
				figure={figure}
				disabled={disabled}
				invalid={invalid}
				open={isFocused}
				className={cn('w-full', className)}
			>
				{children}
			</FieldBox>
		</InputContext.Provider>
	);
}

function Left({ children, className }: { children: React.ReactNode; className?: string }) {
	return <View className={cn('justify-center pl-3', className)}>{children}</View>;
}

interface InputFieldProps extends RNTextInputProps, InvalidAria {
	ref?: React.Ref<TextInputInstance>;
	type?:
		| 'text'
		| 'numeric'
		| 'email'
		| 'phone'
		| 'decimal'
		| 'url'
		| 'ascii'
		| 'numbers'
		| 'name-phone'
		| 'twitter'
		| 'web-search';
	className?: string;
}

function InputField({
	ref,
	className,
	placeholderTextColor,
	type = 'text',
	editable = true,
	// Field type is capped at 1.3x for the same reason `Text` is: a larger OS
	// text size must not break a form row. A caller's prop still wins.
	maxFontSizeMultiplier = MAX_FONT_SCALE,
	...props
}: InputFieldProps) {
	const { setIsFocused } = useInputContext();
	// The box's text tone: a TextInput's colour does not inherit from the View around it.
	const fieldText = React.useContext(TextClassContext);
	const inputRef = React.useRef<TextInputInstance>(null);
	const mergedRef = useMergedRef(ref ?? null, inputRef);

	let keyboardType: RNTextInputProps['keyboardType'] = 'default';
	let inputMode: RNTextInputProps['inputMode'] = 'text';

	switch (type) {
		case 'numeric':
			keyboardType = 'numeric';
			inputMode = 'numeric';
			break;
		case 'email':
			keyboardType = 'email-address';
			inputMode = 'email';
			break;
		case 'phone':
			keyboardType = 'phone-pad';
			inputMode = 'tel';
			break;
		case 'decimal':
			keyboardType = 'decimal-pad';
			inputMode = 'decimal';
			break;
		case 'url':
			keyboardType = 'url';
			inputMode = 'url';
			break;
		case 'ascii':
			keyboardType = 'ascii-capable';
			inputMode = 'text';
			break;
		case 'numbers':
			keyboardType = 'numbers-and-punctuation';
			inputMode = 'numeric';
			break;
		case 'name-phone':
			keyboardType = 'name-phone-pad';
			inputMode = 'text';
			break;
		case 'twitter':
			keyboardType = 'twitter';
			inputMode = 'text';
			break;
		case 'web-search':
			keyboardType = 'web-search';
			inputMode = 'search';
			break;
		default:
			keyboardType = 'default';
			inputMode = 'text';
	}

	/**
	 * Workaround for autoFocus not working reliably on RNTextInput.
	 * Other components (popover, combobox) may steal focus, so we delay the focus call.
	 * Empty dependency array is intentional - run once on mount only.
	 *
	 * @FIXME - Investigate root cause of autoFocus not working and remove this workaround.
	 */
	React.useEffect(() => {
		const timer = setTimeout(() => {
			if (props.autoFocus && inputRef.current) {
				inputRef.current?.focus();
			}
		}, 50);
		return () => clearTimeout(timer);
	}, []);

	return (
		<RNTextInput
			ref={mergedRef}
			editable={editable}
			className={cn(
				fieldText,
				// iOS places a single line's glyphs inside the line box by the font's own metrics: a
				// 1em box draws them high, a taller one puts the spare leading above them. 1.2em is
				// SF's ascent + descent, so the glyphs sit centred. Browsers centre input text
				// themselves, so web keeps the tight box. The web class stays bare (`leading-none`, not
				// `web:`): a caller's `text-amt` carries its own line-height, and only the bare utility
				// outranks it in the cascade (the gallery's figure cell moved under the variant).
				'native:leading-[1.2] w-full flex-1 bg-transparent px-3 py-2 leading-none outline-none',
				// The root carries the disabled opacity; a second one here would compound to 20 %.
				!editable && 'web:cursor-not-allowed',
				className
			)}
			// placeholderTextColor={placeholderTextColor || 'text-muted-foreground'}
			keyboardType={keyboardType}
			inputMode={inputMode}
			maxFontSizeMultiplier={maxFontSizeMultiplier}
			{...props}
			onFocus={(e) => {
				setIsFocused(true);
				props.onFocus?.(e);
			}}
			onBlur={(e) => {
				setIsFocused(false);
				props.onBlur?.(e);
			}}
		/>
	);
}

function Right({ children, className }: { children: React.ReactNode; className?: string }) {
	return <View className={cn('justify-center pr-1', className)}>{children}</View>;
}

interface InputProps
	extends Omit<InputFieldProps, 'children'>, Omit<RootProps, 'children' | 'editable'> {
	clearable?: boolean;
	/** testID for the clear (×) button — E2E flows clear a filled field through it. */
	clearTestID?: string;
	/** A glyph at the field's leading edge that says what the field is for (a search field's lens). */
	leftIcon?: IconName;
	defaultValue?: string;
	inputClassName?: string;
}

function Input({
	className,
	inputClassName,
	editable = true,
	disabled = false,
	type,
	clearable = false,
	clearTestID,
	leftIcon,
	value: valueProp,
	defaultValue,
	onChangeText,
	ref,
	...props
}: InputProps) {
	const [value, setValue] = useControllableState<string>({
		prop: valueProp,
		defaultProp: defaultValue,
		onChange: onChangeText,
	});
	const isDisabled = disabled || !editable;
	const inputRef = React.useRef<TextInputInstance>(null);
	const mergedRef = useMergedRef(ref ?? null, inputRef);

	/**
	 * NOTE - we need to trigger the onChange callback if it exists
	 * otherwise the parent component won't know the value has changed
	 */
	const handleClear = () => {
		setValue('');
		if (typeof props?.onChange === 'function') {
			// Web-specific workaround: simulate a change event for parent components
			props.onChange({ target: { value: '' } } as unknown as Parameters<
				NonNullable<RNTextInputProps['onChange']>
			>[0]);
		}
		if (inputRef.current) {
			inputRef.current.focus();
		}
	};

	return (
		<Root className={className} disabled={isDisabled} invalid={props['aria-invalid']}>
			{leftIcon && (
				// The glyph sits inside the field's border, so a tap on it is a tap on the field:
				// it focuses the input rather than being a dead strip (Codex review on #2396).
				<Pressable
					className="justify-center pl-3"
					accessible={false}
					tabIndex={-1}
					onPress={() => inputRef.current?.focus()}
					testID={props.testID ? `${props.testID}-icon` : undefined}
				>
					<Icon name={leftIcon} className="text-muted-foreground" />
				</Pressable>
			)}
			<InputField
				ref={mergedRef}
				type={type}
				editable={!isDisabled}
				value={value}
				onChangeText={setValue}
				className={cn(leftIcon && 'pl-2', inputClassName)}
				{...props}
			/>
			{clearable && value !== undefined && value.length > 0 && (
				<Right>
					<IconButton
						name="close"
						size="sm"
						onPress={handleClear}
						accessibilityLabel="Clear text"
						testID={clearTestID}
					/>
				</Right>
			)}
		</Root>
	);
}

Input.Root = Root;
Input.Left = Left;
Input.InputField = InputField;
Input.Right = Right;

export { Input };
export type { InputProps };
