import { getErrorMessage, getLogger } from '@wcpos/utils/logger';

import {
	type DisplayConfigInput,
	type DisplayEvent,
	DisplaySession,
	IDLE_AFTER_COMPLETE_MS,
} from './display-session';
import { createOfferer, type OffererPeer } from './peer';
import {
	createSignalingClient,
	type DisplayRegistryRow,
	type HttpFunction,
	type PairingCode,
} from './signaling-client';

import type { IceServer } from './ice-servers';

const logger = getLogger(['wcpos', 'customer-display', 'service']);
// Five seconds is the POS-side signaling and pairing-registry cadence in contract v1.
const REGISTRY_POLL_MS = 5000;
// Two seconds matches the display page's own poll; used only while the server reports a display
// online but its session is not yet configured, so a switched-off display adds no load.
const HANDSHAKE_POLL_MS = 2000;
// Slow poll while every display is configured, so a rebooted display's `ready` is read. The front
// desk ruled the reconnect cadence at 5 s on Pro #824 step 5 (step limit 15 s): a 5 s poll sees a
// display's `ready` within 5 s, leaving room for the 2-6 s handshake.
const CONNECTED_POLL_MS = 5_000;
export interface CustomerDisplayServiceOptions {
	http: HttpFunction;
	deviceId: string;
	posKey: string | null;
	storeId: number;
	siteRestRoot: string;
	createPeer?: () => OffererPeer;
	iceServers?: IceServer[];
	snapshotFallback?: boolean;
	now?: () => Date;
}
export interface CustomerDisplayState {
	displays: DisplayRegistryRow[];
	pairingCode: PairingCode | null;
}
export class CustomerDisplayService {
	private readonly signaling;
	private readonly options: CustomerDisplayServiceOptions;
	private readonly sessions = new Map<string, DisplaySession>();
	private readonly listeners = new Set<() => void>();
	private displays: DisplayRegistryRow[] = [];
	private pairingCode: PairingCode | null = null;
	private pairingDisplayIds = new Set<string>();
	private config: DisplayConfigInput | null = null;
	private currentState: DisplayEvent | null = null;
	private lastPublished: string | null = null;
	private suppressIdleUntil = 0;
	private pendingIdle: DisplayEvent | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private registryReadSucceeded = false;
	private registryGeneration = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private stopped = false;

	constructor(options: CustomerDisplayServiceOptions) {
		this.options = options;
		this.signaling = createSignalingClient(options.siteRestRoot, options.http, options.posKey);
	}
	start(): void {
		void this.refreshDisplays().catch((error) => {
			logger.warn('Customer display registry refresh failed', {
				context: { error: getErrorMessage(error) },
			});
		});
	}
	// Foreground: read the registry and signals at once instead of waiting for the next poll.
	wake(): void {
		if (!this.stopped) this.start();
	}
	configure(config: DisplayConfigInput): void {
		if (JSON.stringify(config) === JSON.stringify(this.config)) return;
		this.config = config;
		this.sessions.forEach((session) => session.refreshConfig());
	}
	async refreshDisplays(): Promise<void> {
		if (this.stopped) return;
		const generation = ++this.registryGeneration;
		try {
			const displays = (await this.signaling.listDisplays(this.options.deviceId)).filter(
				({ store_id }) => store_id === 0 || store_id === this.options.storeId
			);
			if (this.stopped || generation !== this.registryGeneration) return;
			this.registryReadSucceeded = true;
			if (this.pairingCode && displays.some(({ id }) => !this.pairingDisplayIds.has(id))) {
				this.pairingCode = null;
			}
			this.displays = displays.map((display) =>
				this.sessions.get(display.id)?.isOpen ? { ...display, connected: true } : display
			);
			const present = new Set(displays.map(({ id }) => id));
			for (const [id, session] of this.sessions) {
				if (!present.has(id)) {
					this.sessions.delete(id);
					session.close();
				}
			}
			for (const display of displays) {
				let session = this.sessions.get(display.id);
				if (!session) {
					session = new DisplaySession({
						display,
						deviceId: this.options.deviceId,
						signaling: this.signaling,
						createPeer: this.options.createPeer ?? (() => this.createOffererPeer()),
						snapshotFallback: this.options.snapshotFallback === true,
						getConfig: () => this.config,
						getCurrentState: () => this.currentState,
						onConnectionChange: () => {
							this.displays = this.displays.map((current) =>
								current.id === display.id
									? { ...current, connected: session?.isOpen ?? false }
									: current
							);
							this.emit();
							this.schedule();
						},
						now: this.options.now,
					});
					this.sessions.set(display.id, session);
				} else {
					session.updateDisplay(display);
				}
				try {
					await session.poll();
				} catch (error) {
					logger.warn('Customer display session poll failed', {
						context: { displayId: display.id, error: getErrorMessage(error) },
					});
				}
				if (this.stopped) return;
			}
			this.emit();
		} finally {
			this.schedule();
		}
	}
	async mintPairingCode(): Promise<PairingCode | null> {
		if (this.stopped) return null;
		const generation = ++this.registryGeneration;
		const displays = (await this.signaling.listDisplays(this.options.deviceId)).filter(
			({ store_id }) => store_id === 0 || store_id === this.options.storeId
		);
		if (this.stopped || generation !== this.registryGeneration) return null;
		this.registryReadSucceeded = true;
		this.displays = displays;
		const code = await this.signaling.mintPairingCode(this.options.deviceId, this.options.storeId);
		if (this.stopped) return null;
		this.pairingCode = code;
		this.pairingDisplayIds = new Set(displays.map(({ id }) => id));
		this.emit();
		this.schedule();
		return code;
	}
	async forget(displayId: string): Promise<void> {
		const session = this.sessions.get(displayId);
		try {
			await session?.forget();
			await this.signaling.forget(displayId, this.options.deviceId);
		} catch (error) {
			this.sessions.delete(displayId);
			this.schedule();
			throw error;
		}
		this.sessions.delete(displayId);
		this.displays = this.displays.filter(({ id }) => id !== displayId);
		this.emit();
		this.schedule();
	}
	publish(event: DisplayEvent): boolean {
		const now = (this.options.now ?? (() => new Date()))().getTime();
		if (
			event.action === 'cart.updated' ||
			(event.action === 'payment.state' && event.payload.state !== 'complete')
		) {
			this.suppressIdleUntil = 0;
		}
		if (event.action === 'display.idle' && now < this.suppressIdleUntil) {
			this.pendingIdle = event;
			if (this.idleTimer) clearTimeout(this.idleTimer);
			this.idleTimer = setTimeout(() => {
				const pendingIdle = this.pendingIdle;
				this.pendingIdle = null;
				this.idleTimer = null;
				if (pendingIdle) this.publish(pendingIdle);
			}, this.suppressIdleUntil - now);
			return false;
		}
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = null;
		this.pendingIdle = null;
		const serialised = JSON.stringify(event);
		if (serialised === this.lastPublished) return false;
		if (event.action === 'payment.state' && event.payload.state === 'complete') {
			this.suppressIdleUntil = now + IDLE_AFTER_COMPLETE_MS;
		}
		this.lastPublished = serialised;
		this.currentState = event;
		this.sessions.forEach((session, displayId) => {
			try {
				session.publish(event);
			} catch (error) {
				logger.warn('Customer display publish failed', {
					context: { displayId, error: getErrorMessage(error) },
				});
				session.close();
				this.sessions.delete(displayId);
				this.schedule();
			}
		});
		return true;
	}

	getState(): CustomerDisplayState {
		return { displays: [...this.displays], pairingCode: this.activePairingCode() };
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private createOffererPeer(): OffererPeer {
		try {
			return createOfferer(this.options.iceServers);
		} catch (error) {
			if (this.options.iceServers === undefined) throw error;
			logger.warn('Customer display ICE servers refused; using the default STUN servers', {
				context: { error: getErrorMessage(error) },
			});
			return createOfferer();
		}
	}

	private activePairingCode(): PairingCode | null {
		const now = (this.options.now ?? (() => new Date()))().getTime();
		if (this.pairingCode && this.pairingCode.expires_at * 1000 <= now) {
			this.pairingCode = null;
			this.emit();
		}
		return this.pairingCode;
	}

	private emit(): void {
		this.listeners.forEach((listener) => listener());
	}

	private schedule(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (this.stopped) return;
		const needsPoll =
			!this.registryReadSucceeded ||
			this.activePairingCode() ||
			this.displays.some(({ id }) => !this.sessions.get(id)?.isConfigured);
		// With no display at all there is no `ready` to read, so nothing is scheduled.
		if (needsPoll || this.displays.length > 0) {
			const handshaking = this.displays.some(
				({ id, connected }) => connected && !this.sessions.get(id)?.isConfigured
			);
			const delay = handshaking
				? HANDSHAKE_POLL_MS
				: needsPoll
					? REGISTRY_POLL_MS
					: CONNECTED_POLL_MS;
			this.timer = setTimeout(() => {
				void this.refreshDisplays().catch((error) => {
					logger.warn('Customer display registry poll failed', {
						context: { error: getErrorMessage(error) },
					});
				});
			}, delay);
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = null;
		this.pendingIdle = null;
		this.sessions.forEach((session) => session.close());
		this.sessions.clear();
	}
}
