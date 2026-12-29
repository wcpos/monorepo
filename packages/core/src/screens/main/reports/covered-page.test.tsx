/** @jest-environment jsdom */
import '@testing-library/jest-dom';
import * as React from 'react';

import { render, screen } from '@testing-library/react';

import { CoveredPage } from './covered-page';

it('shows the page without an inert attribute or a cover', () => {
	render(
		<CoveredPage>
			<div data-testid="child" />
		</CoveredPage>
	);
	const page = screen.getByTestId('covered-page');
	expect(page).toContainElement(screen.getByTestId('child'));
	expect(page).not.toHaveAttribute('inert');
	expect(page.nextElementSibling).toBeNull();
});

it('keeps the same child mounted through covering and uncovering', () => {
	const mounted = jest.fn();
	function Child() {
		React.useEffect(() => {
			mounted();
		}, []);
		return <div data-testid="child" />;
	}
	const { rerender } = render(
		<CoveredPage>
			<Child />
		</CoveredPage>
	);
	const child = screen.getByTestId('child');
	rerender(
		<CoveredPage cover={<div />}>
			<Child />
		</CoveredPage>
	);
	expect(screen.getByTestId('child')).toBe(child);
	rerender(
		<CoveredPage>
			<Child />
		</CoveredPage>
	);
	expect(screen.getByTestId('child')).toBe(child);
	expect(mounted).toHaveBeenCalledTimes(1);
});

it('makes the covered page inert and hides it from assistive technology while leaving the cover outside', () => {
	render(<CoveredPage cover={<div data-testid="cover" />} />);
	const page = screen.getByTestId('covered-page');
	expect(page).toHaveAttribute('inert');
	expect(page).toHaveAttribute('aria-hidden', 'true');
	const cover = screen.getByTestId('cover');
	expect(cover).toBeInTheDocument();
	expect(page).not.toContainElement(cover);
});
