import React from 'react';
import type { Pressable, PressableStateCallbackType } from 'react-native';

import { cva } from 'class-variance-authority';

import { HStack } from '../hstack';
import { Icon, type IconName, type IconProps } from '../icon';
import { useThemeTraits } from '../lib/theme-traits';
import { cn } from '../lib/utils';
import { Loader } from '../loader';
import { PressableSurface, type PressableSurfaceProps } from '../pressable-surface';
import { Text } from '../text';
import { TextClassContext } from '../text/context';

import type { VariantProps } from 'class-variance-authority';

/**
 * The label inside a `Button`. Colour AND font size arrive automatically from
 * the Button's `variant`/`size` props via `TextClassContext` — a `<ButtonText>`
 * written by hand still picks them up. Do NOT re-state them as a className
 * (`<Button size="sm"><ButtonText className="text-sm">` is redundant, and
 * `className="text-destructive"` on a solid variant paints red text on a
 * primary fill). Reach for a different `variant`/`size`, or add one here.
 *
 * One line by default: a label never wraps inside a fixed-height button, in
 * any locale. A caller that wants more passes `numberOfLines` itself.
 */
function ButtonText(props: React.ComponentProps<typeof Text>) {
	return <Text numberOfLines={1} {...props} />;
}

const buttonVariants = cva(
	'web:transition-colors flex max-w-full shrink items-center justify-center',
	{
		variants: {
			variant: {
				/**
				 * Solid buttons
				 */
				default: 'bg-primary web:hover:opacity-90 active:opacity-90',
				destructive: 'bg-destructive web:hover:opacity-90 active:opacity-90',

				/**
				 * Outline buttons
				 */
				// The outline IS the variant, so it stays 1 px in every theme: Bold money's 0 px control
				// outline is for fields and chips, and would make this button vanish on a card (CodeRabbit, #3139).
				// The Free strip stays yellow on dark themes, where every primary is too light
				// to stand on the amber: outline the action in the ground's own ink.
				'on-warning':
					'border-warning-foreground/60 web:hover:bg-warning-foreground/10 active:bg-warning-foreground/10 border',
				outline: 'border-border bg-card web:hover:bg-accent active:bg-accent border',
				'outline-destructive':
					'border-destructive bg-card web:hover:bg-destructive active:bg-destructive border',

				/**
				 * Ghost buttons. Plain `ghost` is the quiet button: no surface at rest,
				 * a muted label that turns to the foreground with the hover/press
				 * surface — navigation, escapes and "more" sitting after the primary.
				 * A press is one rung deeper than the hover (`--accent` is step 3, `--selected` step 4), so
				 * a mouse sees the press (§ Design 2: a press shows within 100 ms). The `web:active` twin is
				 * not noise: Uniwind's `web` is a custom variant and sorts after every built-in one, so a
				 * plain `active:` loses to `web:hover:` while the pointer is down (ledger line 24).
				 */
				ghost: 'web:hover:bg-accent active:bg-selected web:active:bg-selected',
				'ghost-destructive': 'bg-destructive/15 web:hover:bg-destructive active:bg-destructive',

				/**
				 * Reads as a link, behaves as a button — no surface at all. For
				 * in-flow navigation (a back affordance, an "open docs" jump), where a
				 * ghost's hover surface would be too much furniture.
				 */
				link: 'bg-transparent',
				/** A title-bar item (Paul, 2026-10-30): no surface on hover or press; the label lifts. */
				bare: '',
			},
			/**
			 * Four sizes, by role: `sm` (36) in rows and toolbars,
			 * `default` (44, the control token) everywhere else, `lg` (56) for the
			 * pane's one sale/commit button — Pay, Take payment, Open/Close register,
			 * New sale. `stack` (56 at least) keeps the control radius and base label, with the icon
			 * over the label, for a labelled verb among equals (the register panel's
			 * Pay in · Pay out · No sale), never the commit button; a translated label may
			 * take two lines, so the height is a floor and the row's buttons stretch alike.
			 * A Button never carries its own height class. A small pill is a
			 * `Chip size="sm"`, never a Button.
			 */
			size: {
				default: 'h-ctl rounded-control px-4 py-2',
				sm: 'rounded-control h-9 px-3',
				lg: 'rounded-commit h-14 px-6',
				stack: 'rounded-control min-h-14 gap-1 px-3 py-2',
			},
		},
		defaultVariants: {
			variant: 'default',
			size: 'default',
		},
		compoundVariants: [
			// The commit shadow and its press belong to the solid commit buttons only (Pay, Take payment,
			// a destructive confirm); an outline or ghost lg keeps the pill without the lift.
			{
				variant: ['default', 'destructive'],
				size: 'lg',
				class:
					'shadow-commit active:shadow-commit-press active:translate-y-[var(--shape-commit-press-y)]',
			},
		],
	}
);

const buttonTextVariants = cva('text-foreground web:transition-colors font-ui text-base', {
	variants: {
		pressed: { true: '', false: '' },
		hovered: { true: '', false: '' },
		variant: {
			/**
			 * Solid buttons
			 */
			default: 'text-primary-foreground font-strong',
			destructive: 'text-destructive-foreground',

			/**
			 * Outline buttons
			 */
			'on-warning': 'text-warning-foreground',
			outline: '',
			'outline-destructive': '',

			/**
			 * Ghost buttons
			 */
			ghost: 'text-muted-foreground',
			'ghost-destructive': 'text-destructive',
			link: 'text-primary web:hover:underline',
			// The key rank (13), muted at rest, as a macOS title bar's text.
			bare: 'text-muted-foreground text-sm font-normal',
		},
		size: {
			default: '',
			sm: 'text-sm',
			lg: 'font-commit text-lg',
			stack: '',
		},
	},
	compoundVariants: [
		{ variant: 'outline', pressed: true, class: 'text-foreground' },
		{ variant: 'outline', hovered: true, class: 'text-foreground' },
		{ variant: 'ghost', pressed: true, class: 'text-foreground' },
		{ variant: 'ghost', hovered: true, class: 'text-foreground' },
		{ variant: 'bare', pressed: true, class: 'text-foreground' },
		{ variant: 'bare', hovered: true, class: 'text-foreground' },
		{ variant: 'outline-destructive', pressed: true, class: 'text-destructive-foreground' },
		{ variant: 'outline-destructive', hovered: true, class: 'text-destructive-foreground' },
		{ variant: 'ghost-destructive', pressed: true, class: 'text-destructive-foreground' },
		{ variant: 'ghost-destructive', hovered: true, class: 'text-destructive-foreground' },
	],
	defaultVariants: {
		variant: 'default',
		size: 'default',
	},
});

/**
 * The instance a `Button`'s `ref` reaches: the props spread onto the
 * `Pressable`, so the ref lands on it. A Dialog's `asChild` trigger and a
 * caller returning focus use it.
 */
type ButtonRef = React.ComponentRef<typeof Pressable>;

type ButtonProps = Omit<PressableSurfaceProps, 'wash' | 'minTarget' | 'selected' | 'dimmed'> &
	VariantProps<typeof buttonVariants> & {
		leftIcon?: IconName | React.ReactElement;
		rightIcon?: IconName | React.ReactElement;
		loading?: boolean;
	};

function Button({
	className,
	variant,
	size,
	leftIcon,
	rightIcon,
	loading,
	children,
	...props
}: ButtonProps) {
	// Always a real boolean, never undefined: on Android, RN only calls
	// `view.setEnabled(...)` when the accessibilityState map carries a
	// `disabled` key (BaseViewManager.setViewState early-returns on null and
	// skips absent keys). Passing `undefined` after a disabled render therefore
	// latches the native view at enabled=false forever — invisible on screen
	// (opacity is className-driven) and to JS touch handling, but TalkBack
	// announces the button as disabled and E2E `enabled: true` waits never
	// pass (monorepo#1614, defect 1).
	const [hovered, setHovered] = React.useState(false);
	const { linkUnderline } = useThemeTraits();
	const disabled = !!(props.disabled || loading);

	/**
	 * Render icon component based on type
	 */
	const renderIcon = (icon: IconName | React.ReactElement, position: 'left' | 'right') => {
		if (typeof icon === 'string') {
			return <Icon name={icon} size={size as IconProps['size']} />;
		}
		return icon;
	};

	/**
	 * Wrap plain string children in ButtonText component to apply text styles
	 */
	const renderChildren = (pressableState: PressableStateCallbackType) => {
		if (typeof children === 'string') {
			return <ButtonText numberOfLines={1}>{children}</ButtonText>;
		}
		if (typeof children === 'function') {
			const rendered = children(pressableState);
			return typeof rendered === 'string' ? (
				<ButtonText numberOfLines={1}>{rendered}</ButtonText>
			) : (
				rendered
			);
		}
		return children;
	};

	return (
		<PressableSurface
			className={buttonVariants({ variant, size, className })}
			role="button"
			// Each variant carries its own wash and lifts its label colour below.
			wash="none"
			// `sm` is drawn under 44 to sit in a row; the finger still gets 44 (§ Design 2).
			minTarget={size === 'sm'}
			{...props}
			onHoverIn={(event) => {
				setHovered(true);
				props.onHoverIn?.(event);
			}}
			onHoverOut={(event) => {
				setHovered(false);
				props.onHoverOut?.(event);
			}}
			aria-disabled={disabled}
			disabled={disabled}
		>
			{(pressableState) => (
				<TextClassContext.Provider
					value={buttonTextVariants({
						variant,
						size,
						pressed: pressableState.pressed,
						hovered,
						className: cn(
							'web:pointer-events-none',
							// A verb on a theme whose link ink is the foreground is marked by its line.
							variant === 'link' && linkUnderline && 'underline'
						),
					})}
				>
					{leftIcon || rightIcon || loading ? (
						<HStack className="max-w-full">
							{loading ? (
								<Loader
									variant={variant as React.ComponentProps<typeof Loader>['variant']}
									size={size as React.ComponentProps<typeof Loader>['size']}
								/>
							) : (
								leftIcon && renderIcon(leftIcon, 'left')
							)}
							{renderChildren(pressableState)}
							{rightIcon && renderIcon(rightIcon, 'right')}
						</HStack>
					) : (
						renderChildren(pressableState)
					)}
				</TextClassContext.Provider>
			)}
		</PressableSurface>
	);
}

export { Button, ButtonText, buttonTextVariants, buttonVariants };
export type { ButtonProps, ButtonRef };
