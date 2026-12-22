/**
 * @jest-environment jsdom
 * @jest-environment-options {"customExportConditions":["node"]}
 */
import * as React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { renderToString } from 'react-dom/server';

import { OverlayHost } from '@wcpos/components/lib/overlay-host/host';
import { usePortalContainer } from '@wcpos/components/lib/portal-container';

import { ReportPanel } from './report-panel';

let mockPhone = false;
jest.mock('@wcpos/components/lib/device', () => ({ useIsPhone: () => mockPhone }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
jest.mock('@wcpos/components/error-boundary', () => ({
	ErrorBoundary: jest.requireActual('react-error-boundary').ErrorBoundary,
}));
jest.mock('@wcpos/components/dialog', () => ({
	Dialog: ({
		children,
		onOpenChange,
	}: React.PropsWithChildren<{ onOpenChange: (open: boolean) => void }>) => (
		<>
			<button onClick={() => onOpenChange(false)}>Close</button>
			{children}
		</>
	),
	DialogContent: ({
		children,
		portalHost,
		testID,
	}: React.PropsWithChildren<{ portalHost: string; testID: string }>) => {
		const container = usePortalContainer(portalHost);
		return container ? createPortal(<div data-testid={testID}>{children}</div>, container) : null;
	},
}));

it('portals the wide panel after the page when both mount together', () => {
	mockPhone = false;
	const { rerender } = render(
		<OverlayHost name="scene:reports">
			<React.Fragment key="sales">
				<div data-testid="page" />
			</React.Fragment>
		</OverlayHost>
	);
	// ReportsScreen re-keys the whole shell while the scene host stays mounted.
	rerender(
		<OverlayHost name="scene:reports">
			<React.Fragment key="closure">
				<div data-testid="page" />
				<ReportPanel testID="panel" onClose={jest.fn()}>
					Closure
				</ReportPanel>
			</React.Fragment>
		</OverlayHost>
	);
	const page = screen.getByTestId('page');
	const panel = screen.getByTestId('panel');
	expect(panel.parentElement).toBe(page.parentElement);
	expect(page.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('calls onClose once when the wide dialog closes', () => {
	mockPhone = false;
	const onClose = jest.fn();
	render(
		<OverlayHost name="scene:reports">
			<ReportPanel testID="panel" onClose={onClose} />
		</OverlayHost>
	);
	fireEvent.click(screen.getByRole('button'));
	expect(onClose).toHaveBeenCalledTimes(1);
});

it('renders the phone page on the first render while the wide panel waits for commit', () => {
	const panel = (
		<ReportPanel testID="panel" onClose={jest.fn()}>
			<span>Closure</span>
		</ReportPanel>
	);
	mockPhone = true;
	expect(renderToString(panel)).toContain('Closure');
	mockPhone = false;
	expect(renderToString(panel)).toBe('');
});
