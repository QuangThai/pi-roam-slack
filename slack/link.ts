// One bot's live link to Slack: who it is, its Socket Mode connection and Web API client, the channels it is in, the
// names of people, and work for one channel taken one at a time. What it hears goes to the bridge through `events`;
// nothing of Pi Roam's here.

import type { Self, SlackMention } from "./inbound.ts";
import { SCOPES } from "./manifest.ts";
import { type Identity, Rest, type SlackChannel, SlackError } from "./rest.ts";
import { type ModeSocket, Socket, type SocketStatus, type Timers } from "./socket.ts";

/** The two tokens of a Slack app: the app's own (`xapp-…`, its connection) and its bot's (`xoxb-…`, everything else). */
export type Tokens = { readonly app: string; readonly bot: string };

/** A channel the bot is in; `shared`: with people of another organization. */
export type KnownChannel = { readonly id: string; readonly name: string; readonly shared: boolean };

/** Which of the app's settings Slack refused. */
export type Refused = "app-token" | "bot-token" | "scopes" | "other";

/** How a link stands. */
export type LinkStatus =
	| { readonly kind: "connecting"; readonly detail: string }
	| { readonly kind: "ready"; readonly app: string; readonly me: Identity }
	| { readonly kind: "failed"; readonly why: Refused; readonly detail: string };

/** What a link tells the bridge. */
export type LinkEvents = {
	readonly status: (status: LinkStatus) => void;
	/** The channels it is in, each time they change. */
	readonly channels: (channels: readonly KnownChannel[]) => void;
	readonly mention: (mention: SlackMention) => void;
};

/** What a link is made with. */
export type LinkOptions = {
	readonly tokens: Tokens;
	readonly api: string;
	readonly files: string;
	readonly socket: (url: string) => ModeSocket;
	readonly fetch: typeof fetch;
	readonly timers: Timers;
	readonly events: LinkEvents;
	/** Where a failure nobody awaits goes. */
	readonly report: (what: string, error: unknown) => void;
};

/** Refusals of a token itself. */
const TOKEN_ERRORS = new Set([
	"invalid_auth",
	"not_authed",
	"account_inactive",
	"token_revoked",
	"token_expired",
	"not_allowed_token_type",
]);

/** The events after which the bot's channels are read again. */
const CHANNEL_EVENTS = new Set([
	"channel_archive",
	"channel_left",
	"channel_rename",
	"group_archive",
	"group_left",
	"group_rename",
]);

/** A refusal of one of the two tokens. */
class TokenError extends SlackError {
	readonly token: "app-token" | "bot-token";

	constructor(token: "app-token" | "bot-token", error: SlackError) {
		super(token === "app-token" ? "the app-level token" : "the bot token", error.code);
		this.token = token;
	}
}

/** One bot's live link (see the file's head). */
export class Link {
	readonly rest: Rest;
	readonly #options: LinkOptions;
	readonly #socket: Socket;
	readonly #names = new Map<string, string>();
	readonly #turns = new Map<string, Promise<void>>();
	#channels = new Map<string, KnownChannel>();
	#me: Identity | undefined;
	/** The app the bot token belongs to (`""`: Slack doesn't say). */
	#botApp = "";
	#stopped = false;

	constructor(options: LinkOptions) {
		this.#options = options;
		this.rest = new Rest({
			token: options.tokens.bot,
			url: options.api,
			files: options.files,
			fetch: options.fetch,
			sleep: (ms) => new Promise((resolve) => options.timers.setTimeout(resolve, ms)),
		});
		this.#socket = new Socket({
			open: () => this.#address(),
			socket: options.socket,
			timers: options.timers,
			status: (status) => this.#onStatus(status),
			event: (type, event) => this.#onEvent(type, event),
		});
	}

	start(): void {
		this.#socket.start();
	}

	/** Disconnects for good. */
	stop(): void {
		this.#stopped = true;
		this.#socket.stop();
	}

	/** The bot itself (empty ids before it connected). */
	get self(): Self {
		return { user: this.#me?.user ?? "", bot: this.#me?.bot ?? "" };
	}

	/** Channel `id` as Slack answers it now, never from memory (it may be shared since); `undefined` when it refuses. */
	async channel(id: string): Promise<KnownChannel | undefined> {
		try {
			const read = channelOf(await this.rest.channel(id));
			this.#channels.set(id, read);
			this.#publish();
			return read;
		} catch (error) {
			this.#options.report(`slack: channel ${id}`, error);
			return undefined;
		}
	}

	/** Reads the names of `people` not known yet; one Slack refuses stays unknown. */
	async learn(people: Iterable<string>): Promise<void> {
		for (const id of people) {
			if (this.#names.has(id)) continue;
			try {
				const name = await this.rest.nameOf(id);
				if (name !== undefined) this.#names.set(id, name);
			} catch (error) {
				if (!(error instanceof SlackError)) throw error;
			}
		}
	}

	/** Person `id`'s name as read (`learn`). */
	nameOf(id: string): string | undefined {
		return this.#names.get(id);
	}

	/** Runs `work` after the work for `key` asked before it ended (one at a time per key). */
	turn(key: string, work: () => Promise<void>): Promise<void> {
		const before = this.#turns.get(key) ?? Promise.resolve();
		const next = before.then(work, work);
		const kept = next.catch(() => {});
		this.#turns.set(key, kept);
		void kept.then(() => {
			if (this.#turns.get(key) === kept) this.#turns.delete(key);
		});
		return next;
	}

	/** An address for the next connection; the bot's token is checked first, once. */
	async #address(): Promise<string> {
		if (this.#me === undefined) {
			try {
				const me = await this.rest.identity();
				// Without them the bot would connect, hear nothing and list no channel: said, not left to be found out.
				this.rest.requireScopes(SCOPES);
				this.#me = me;
			} catch (error) {
				throw tokenError("bot-token", error);
			}
			this.#botApp = await this.rest.appOf(this.#me.bot).catch(() => "");
		}
		try {
			return String((await this.rest.call("apps.connections.open", {}, this.#options.tokens.app)).url);
		} catch (error) {
			throw tokenError("app-token", error);
		}
	}

	#onStatus(status: SocketStatus): void {
		if (this.#stopped) return;
		const { events } = this.#options;
		if (status.kind === "connecting") {
			events.status(status);
			return;
		}
		if (status.kind === "failed") {
			const { error } = status;
			const detail = error instanceof Error ? error.message : String(error);
			const code = error instanceof SlackError ? error.code : "";
			const why = error instanceof TokenError ? error.token : code === "missing_scope" ? "scopes" : "other";
			events.status({ kind: "failed", why, detail });
			return;
		}
		// Tokens of two apps connect well and hear nothing: said, not left to be found out.
		if (status.app !== "" && this.#botApp !== "" && status.app !== this.#botApp) {
			events.status({
				kind: "failed",
				why: "other",
				detail: `the two tokens are of two different Slack apps (${status.app} and ${this.#botApp})`,
			});
			return;
		}
		events.status({ kind: "ready", app: status.app, me: this.#me! });
		this.#refresh();
	}

	#onEvent(type: string, event: unknown): void {
		if (this.#stopped) return;
		if (type === "app_mention") this.#options.events.mention(event as SlackMention);
		else if (CHANNEL_EVENTS.has(type)) this.#refresh();
		else if (type === "member_joined_channel" && (event as { user?: string }).user === this.#me?.user)
			this.#refresh();
	}

	/** Reads the bot's channels again and tells the bridge. */
	#refresh(): void {
		void this.turn("channels", async () => {
			const read = (await this.rest.channels()).map(channelOf);
			this.#channels = new Map(read.map((channel) => [channel.id, channel]));
			this.#publish();
		}).catch((error: unknown) => this.#options.report("slack: the bot's channels", error));
	}

	#publish(): void {
		if (this.#stopped) return;
		this.#options.events.channels([...this.#channels.values()].sort((a, b) => a.name.localeCompare(b.name)));
	}
}

/** `channel` as the bridge knows it. */
function channelOf(channel: SlackChannel): KnownChannel {
	return {
		id: channel.id,
		name: channel.name ?? "",
		shared: channel.is_ext_shared === true || channel.is_pending_ext_shared === true,
	};
}

/** `error` as `token`'s refusal when it is one. */
function tokenError(token: "app-token" | "bot-token", error: unknown): unknown {
	return error instanceof SlackError && TOKEN_ERRORS.has(error.code) ? new TokenError(token, error) : error;
}
