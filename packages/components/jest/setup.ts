import '@testing-library/jest-dom';

if (typeof global.__DEV__ === 'undefined') {
	(global as any).__DEV__ = true;
}

// jsdom has no matchMedia. Every washed `PressableSurface` reads the pointer through it
// (`usePointer` in lib/device), so a suite rendering one would throw. No media query matches
// here: a coarse pointer, as on a tablet (core's jest setup does the same). A test that needs
// the fine pointer names it with `DeviceScope`.
if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
	window.matchMedia = (query: string) =>
		({
			matches: false,
			media: query,
			onchange: null,
			addEventListener: () => {},
			removeEventListener: () => {},
			addListener: () => {},
			removeListener: () => {},
			dispatchEvent: () => false,
		}) as unknown as MediaQueryList;
}
