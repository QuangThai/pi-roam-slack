// One app's Socket Mode connection: asks for an address, connects, acknowledges every envelope at once (Slack sends an
// unacknowledged one again) and hands its event on. An address is good for one connection, so every reconnect asks for
// a new one; Slack refreshes connections every few hours and says so, and the next one is then opened while the old one
// still delivers. There is no resume: what was missed in between is read from the channels' history (the bridge's
// catch-up at each `ready`). A refusal our settings cause (a bad token, a missing scope) is tried again slowly, so the
// bot connects by itself once it is fixed. Nothing of Pi Roam's: the socket, timers and `open` are handed in.

import { SlackError } from "./rest.ts";

/** The part of a WebSocket this uses (`ws`'s, or a test's). */
export type ModeSocket = {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
	addEventListener(type: "close", listener: (event: { readonly code: number; readonly reason: string }) => void): void;
	addEventListener(type: "error", listener: (event: unknown) => void): void;
	/** `ws`'s own: Slack's pings, which show the link is alive. */
	on?(type: "ping", listener: () => void): unknown;
};

/** Timers as the connection uses them (the globals, or a test's). */
export type Timers = {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
};

/** How the connection stands. */
export type SocketStatus =
	| { readonly kind: "connecting"; readonly detail: string }
	| { readonly kind: "ready"; readonly app: string }
	| { readonly kind: "failed"; readonly error: unknown };

/** What a connection is made with. */
export type SocketOptions = {
	/** A new address to connect to (`apps.connections.open`). */
	readonly open: () => Promise<string>;
	readonly socket: (url: string) => ModeSocket;
	readonly timers: Timers;
	readonly status: (status: SocketStatus) => void;
	readonly event: (type: string, event: unknown) => void;
};

/** The longest pause between reconnects. */
const BACKOFF_MAX_MS = 60_000;

/** The pause after a refusal only a person can fix. */
const REFUSED_RETRY_MS = 60_000;

/** How long a link may be silent once Slack pinged on it: longer, it is dead (a machine that slept). */
const SILENT_MAX_MS = 90_000;

/** How long an address or a connection's `hello` is waited for. */
const HELLO_MAX_MS = 30_000;

/** Refusals that pass by themselves; any other of Slack's needs a person. */
const PASSING = new Set(["ratelimited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);

/** An envelope as Slack sends it. */
type Envelope = {
	readonly type?: string;
	readonly envelope_id?: string;
	readonly reason?: string;
	readonly connection_info?: { readonly app_id?: string };
	readonly payload?: { readonly event?: { readonly type?: string } };
};

/** One app's connection (see the file's head). */
export class Socket {
	readonly #options: SocketOptions;
	/** The connection opened last, and the ones it replaces, which close by themselves. */
	#current: ModeSocket | undefined;
	readonly #open = new Set<ModeSocket>();
	/** Counts the connection attempts: an older one's address comes too late. */
	#attempt = 0;
	#failures = 0;
	#retry: unknown;
	#silence: unknown;
	#stopped = false;

	constructor(options: SocketOptions) {
		this.#options = options;
	}

	start(): void {
		if (!this.#stopped && this.#attempt === 0) void this.#connect();
	}

	/** Disconnects for good. */
	stop(): void {
		this.#stopped = true;
		this.#options.timers.clearTimeout(this.#retry);
		this.#options.timers.clearTimeout(this.#silence);
		for (const socket of this.#open) socket.close(1000, "stopped");
		this.#open.clear();
		this.#current = undefined;
	}

	async #connect(): Promise<void> {
		const attempt = ++this.#attempt;
		const late = () => this.#stopped || attempt !== this.#attempt;
		this.#watch(HELLO_MAX_MS, "Slack didn't answer");
		let socket: ModeSocket;
		try {
			const url = await this.#options.open();
			if (late()) return;
			socket = this.#options.socket(url);
		} catch (error) {
			if (!late()) this.#refused(error);
			return;
		}
		this.#current = socket;
		this.#open.add(socket);
		socket.addEventListener("message", (event) => this.#onMessage(socket, event.data));
		socket.addEventListener("close", (event) => {
			this.#open.delete(socket);
			if (this.#current === socket) this.#lost(`${event.code} ${event.reason}`.trim());
		});
		// An error is followed by its close, which decides.
		socket.addEventListener("error", () => {});
		socket.on?.("ping", () => {
			if (this.#current === socket) this.#watch(SILENT_MAX_MS, "the connection went silent");
		});
	}

	#onMessage(socket: ModeSocket, data: unknown): void {
		if (this.#stopped) return;
		let envelope: Envelope;
		try {
			// Trust boundary: Slack's JSON text.
			envelope = JSON.parse(String(data)) as Envelope;
		} catch {
			return;
		}
		if (envelope.envelope_id !== undefined) {
			try {
				socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
			} catch {
				// Closing under the send: Slack sends the envelope again on the next connection.
			}
		}
		if (envelope.type === "hello") {
			if (this.#current !== socket) return;
			this.#failures = 0;
			// Pings, once seen, watch it from here.
			this.#options.timers.clearTimeout(this.#silence);
			this.#options.status({ kind: "ready", app: envelope.connection_info?.app_id ?? "" });
		} else if (envelope.type === "disconnect") {
			// The old connection delivers until Slack closes it; the next one opens beside it.
			if (this.#current !== socket) return;
			if (envelope.reason === "link_disabled") {
				this.#refused(new SlackError("Socket Mode", "it is switched off for the app"));
				return;
			}
			this.#current = undefined;
			void this.#connect();
		} else if (envelope.type === "events_api") {
			const event = envelope.payload?.event;
			if (event?.type !== undefined) this.#options.event(event.type, event);
		}
	}

	/** Connects anew after `ms` of silence from now. */
	#watch(ms: number, why: string): void {
		this.#options.timers.clearTimeout(this.#silence);
		this.#silence = this.#options.timers.setTimeout(() => {
			const socket = this.#current;
			this.#lost(why);
			socket?.close(4000, why);
		}, ms);
	}

	/** The connection is gone: a new one after a growing pause. */
	#lost(why: string): void {
		if (this.#stopped) return;
		this.#current = undefined;
		this.#options.status({ kind: "connecting", detail: why });
		this.#later(Math.min(BACKOFF_MAX_MS, 1_000 * 2 ** Math.min(this.#failures++, 10)));
	}

	/** No address, or the app's settings are against it. */
	#refused(error: unknown): void {
		const ours = error instanceof SlackError && !PASSING.has(error.code) && !error.code.startsWith("HTTP");
		if (!ours) {
			this.#lost(error instanceof Error ? error.message : String(error));
			return;
		}
		this.#current = undefined;
		this.#options.status({ kind: "failed", error });
		this.#later(REFUSED_RETRY_MS);
	}

	#later(ms: number): void {
		const { timers } = this.#options;
		timers.clearTimeout(this.#silence);
		timers.clearTimeout(this.#retry);
		// An attempt under way is given up on.
		this.#attempt++;
		this.#retry = timers.setTimeout(() => {
			if (!this.#stopped) void this.#connect();
		}, ms);
	}
}

/** The process's timers. */
export const GLOBAL_TIMERS: Timers = {
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
};
