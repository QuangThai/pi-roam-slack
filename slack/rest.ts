// One app's calls to Slack's Web API: post an answer (split at Slack's length), read a channel's or thread's messages,
// people and channels, mark a message seen, move files. Slack answers a refusal with HTTP 200 and `ok: false`, a rate
// limit with 429 and a `Retry-After` header (waited out); a server error or lost connection is tried again after a pause. Nothing of Pi
// Roam's: `fetch` and the pause are handed in, so a test drives it with fakes.

import { chunks } from "./chunks.ts";
import type { SlackMessage } from "./inbound.ts";
import { muted } from "./outbound.ts";
import { later } from "./times.ts";

/** Slack's Web API address. */
export const API_URL = "https://slack.com/api";

/** The one host the bot's token may be sent to for a file. */
export const FILES_HOST = "files.slack.com";

/** The most characters of one message: under the 12,000 `markdown_text` takes. */
const MESSAGE_MAX = 11_000;

/** How often a call is tried at most (rate limits, server errors, a lost connection). */
const TRIES = 5;

/** The calls that post: done twice they show twice, so one that may have arrived is not tried again. */
const ONCE = new Set(["chat.postMessage", "files.completeUploadExternal"]);

/** The network failures of a call that never reached Slack. */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

/** The most messages asked for a page (Slack recommends no more). */
const PAGE = 200;

/** The most pages of one thread read (Slack lists a thread from its start). */
const THREAD_PAGES = 10;

/** What a client is made with. */
export type RestOptions = {
	/** The bot's token (`xoxb-…`). */
	readonly token: string;
	/** The API's address (`API_URL`). */
	readonly url: string;
	/** The origin files are read from with the token (`https://files.slack.com`). */
	readonly files: string;
	readonly fetch: typeof fetch;
	readonly sleep: (ms: number) => Promise<void>;
};

/** A refusal from Slack: its error code (`invalid_auth`, `missing_scope`, …) and what it says is needed. */
export class SlackError extends Error {
	readonly code: string;

	constructor(method: string, code: string, needed = "") {
		super(`slack: ${method}: ${code}${needed === "" ? "" : ` (needs ${needed})`}`);
		this.code = code;
	}
}

/** Who a bot token is: its workspace, its user, its bot's id. */
export type Identity = {
	readonly team: string;
	readonly teamName: string;
	readonly user: string;
	readonly name: string;
	readonly bot: string;
};

/** A channel as Slack answers it (the fields read). */
export type SlackChannel = {
	readonly id: string;
	readonly name?: string;
	readonly is_archived?: boolean;
	readonly is_ext_shared?: boolean;
	readonly is_pending_ext_shared?: boolean;
};

/** Messages oldest first; `cut` when earlier ones were left out. */
export type Messages = { readonly messages: SlackMessage[]; readonly cut: boolean };

/** Which messages are read: after `after` and up to `last` (both left out: no bound), the newest `most`. */
export type Range = { readonly after?: string | undefined; readonly last?: string | undefined; readonly most: number };

/** A page of a list. */
type Paged = { readonly has_more?: boolean; readonly response_metadata?: { readonly next_cursor?: string } };

/** One app's Web API client (see the file's head). */
export class Rest {
	readonly #options: RestOptions;
	/** The scopes the token was granted, as Slack's last answer to it said; `undefined`: it hasn't said. */
	#granted: readonly string[] | undefined;

	constructor(options: RestOptions) {
		this.#options = options;
	}

	/** Who the token is. */
	async identity(): Promise<Identity> {
		const answer = await this.call("auth.test", {});
		const text = (key: string) => String(answer[key] ?? "");
		return {
			team: text("team_id"),
			teamName: text("team"),
			user: text("user_id"),
			name: text("user"),
			bot: text("bot_id"),
		};
	}

	/** Refuses, as Slack would at the first use, when the token lacks one of `wanted`; a silent Slack passes. */
	requireScopes(wanted: readonly string[]): void {
		const missing = wanted.filter((scope) => this.#granted?.includes(scope) === false);
		if (missing.length > 0) throw new SlackError("auth.test", "missing_scope", missing.join(", "));
	}

	/** The app bot `bot` belongs to; `""` when Slack doesn't say. */
	async appOf(bot: string): Promise<string> {
		const answer = (await this.call("bots.info", { bot })) as { bot?: { app_id?: string } };
		return answer.bot?.app_id ?? "";
	}

	/** Every channel the bot is in, archived ones left out. */
	async channels(): Promise<SlackChannel[]> {
		const all: SlackChannel[] = [];
		let cursor = "";
		do {
			const page = (await this.call("users.conversations", {
				types: "public_channel,private_channel",
				exclude_archived: "true",
				limit: String(PAGE),
				...(cursor === "" ? {} : { cursor }),
			})) as Paged & { channels?: SlackChannel[] };
			all.push(...(page.channels ?? []));
			cursor = page.response_metadata?.next_cursor ?? "";
		} while (cursor !== "");
		return all;
	}

	/** Channel `channel` as Slack answers it. */
	async channel(channel: string): Promise<SlackChannel> {
		return ((await this.call("conversations.info", { channel })) as { channel: SlackChannel }).channel;
	}

	/** The name of person (or bot user) `user`; `undefined` when Slack has none. */
	async nameOf(user: string): Promise<string | undefined> {
		type Profile = { readonly display_name?: string; readonly real_name?: string };
		const answer = (await this.call("users.info", { user })) as {
			user?: { readonly name?: string; readonly real_name?: string; readonly profile?: Profile };
		};
		const found = answer.user;
		const names = [found?.profile?.display_name, found?.profile?.real_name, found?.real_name, found?.name];
		return names.find((name) => name !== undefined && name !== "");
	}

	/** The messages of channel `channel` itself (no thread's replies) in `range`. */
	async history(channel: string, { after, last, most }: Range): Promise<Messages> {
		const newest: SlackMessage[] = [];
		let cursor = "";
		for (;;) {
			// `inclusive` counts for both ends: the one at `after` is taken out below.
			const page = (await this.call("conversations.history", {
				channel,
				limit: String(Math.min(PAGE, most + 1)),
				inclusive: "true",
				...(after === undefined ? {} : { oldest: after }),
				...(last === undefined ? {} : { latest: last }),
				...(cursor === "" ? {} : { cursor }),
			})) as Paged & { messages?: SlackMessage[] };
			newest.push(...inRange(page.messages ?? [], after, last));
			cursor = page.response_metadata?.next_cursor ?? "";
			if (newest.length > most || cursor === "") break;
		}
		return { messages: newest.slice(0, most).reverse(), cut: newest.length > most };
	}

	/** The messages of the thread under message `root` of channel `channel` in `range`, that message included. */
	async replies(channel: string, root: string, { after, last, most }: Range): Promise<Messages> {
		const all: SlackMessage[] = [];
		let cursor = "";
		for (let page = 0; page < THREAD_PAGES; page++) {
			const answer = (await this.call("conversations.replies", {
				channel,
				ts: root,
				limit: String(PAGE),
				inclusive: "true",
				...(after === undefined ? {} : { oldest: after }),
				...(last === undefined ? {} : { latest: last }),
				...(cursor === "" ? {} : { cursor }),
			})) as Paged & { messages?: SlackMessage[] };
			all.push(...inRange(answer.messages ?? [], after, last));
			cursor = answer.response_metadata?.next_cursor ?? "";
			if (cursor === "") break;
		}
		return { messages: all.slice(-most), cut: all.length > most };
	}

	/**
	 * Posts `text` (Markdown) to channel `channel`, under message `root` when given, as one message per chunk in order.
	 * It never notifies a whole channel or group (`muted`).
	 */
	async post(channel: string, text: string, root?: string): Promise<void> {
		for (const part of chunks(muted(text), MESSAGE_MAX))
			await this.call("chat.postMessage", {
				channel,
				markdown_text: part,
				unfurl_links: "false",
				unfurl_media: "false",
				...(root === undefined ? {} : { thread_ts: root }),
			});
	}

	/** Shows (`on`) or takes back the bot's "seen" reaction on message `ts`. */
	async seen(channel: string, ts: string, on: boolean): Promise<void> {
		await this.call(on ? "reactions.add" : "reactions.remove", { channel, timestamp: ts, name: "eyes" });
	}

	/** Posts file `name` (`data`) with `text` to channel `channel`, under message `root` when given. */
	async postFile(channel: string, name: string, data: Uint8Array, text: string, root?: string): Promise<void> {
		const ticket = (await this.call("files.getUploadURLExternal", {
			filename: name,
			length: String(data.length),
		})) as { upload_url: string; file_id: string };
		// The address is a ticket of its own: no token goes with it. Copied into a plain ArrayBuffer: what a body takes.
		const sent = await this.#options.fetch(ticket.upload_url, {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body: new Uint8Array(data),
		});
		if (!sent.ok) throw new SlackError("file upload", `HTTP ${sent.status}`);
		await this.call("files.completeUploadExternal", {
			files: JSON.stringify([{ id: ticket.file_id, title: name }]),
			channel_id: channel,
			...(text === "" ? {} : { initial_comment: muted(text) }),
			...(root === undefined ? {} : { thread_ts: root }),
		});
	}

	/**
	 * The bytes of the file at `url`, at most `max`. The token is sent to Slack's file host alone: any other address is
	 * refused, and so is a redirect.
	 */
	async download(url: string, max: number, signal?: AbortSignal): Promise<Uint8Array> {
		if (!URL.canParse(url) || new URL(url).origin !== new URL(this.#options.files).origin)
			throw new Error("not a file kept by Slack");
		const response = await this.#options.fetch(url, {
			headers: { authorization: `Bearer ${this.#options.token}` },
			redirect: "manual",
			...(signal === undefined ? {} : { signal }),
		});
		if (response.status !== 200 || response.body === null)
			throw new Error(`the download failed (${response.status})`);
		// Without the scope Slack answers its sign-in page.
		if (
			(response.headers.get("content-type") ?? "").startsWith("text/html") &&
			!/\.html?$/i.test(new URL(url).pathname)
		)
			throw new Error("Slack answered a page instead of the file (is files:read granted?)");
		const parts: Uint8Array[] = [];
		let size = 0;
		for await (const part of response.body) {
			size += part.length;
			if (size > max) throw new Error("too large to download");
			parts.push(part);
		}
		return Buffer.concat(parts);
	}

	/** Calls `method` with `args` as the bot, or with `token`; answers Slack's words (read for the fields named). */
	async call(
		method: string,
		args: Readonly<Record<string, string>>,
		token = this.#options.token,
	): Promise<Record<string, unknown>> {
		for (let attempt = 1; ; attempt++) {
			let response: Response;
			try {
				response = await this.#options.fetch(`${this.#options.url}/${method}`, {
					method: "POST",
					headers: { authorization: `Bearer ${token}` },
					body: new URLSearchParams(args),
				});
			} catch (error) {
				if (attempt >= TRIES || !(neverSent(error) || !ONCE.has(method))) throw error;
				await this.#options.sleep(1000 * attempt);
				continue;
			}
			if (attempt < TRIES && response.status === 429) {
				const wait = Number(response.headers.get("retry-after") ?? "1");
				await this.#options.sleep(1000 * (Number.isFinite(wait) && wait > 0 ? wait : 1));
				continue;
			}
			if (attempt < TRIES && response.status >= 500) {
				await this.#options.sleep(1000 * attempt);
				continue;
			}
			if (!response.ok) throw new SlackError(method, `HTTP ${response.status}`);
			const scopes = response.headers.get("x-oauth-scopes");
			if (scopes !== null && token === this.#options.token)
				this.#granted = scopes.split(",").map((scope) => scope.trim());
			// Trust boundary: Slack's JSON.
			const answer = (await response.json()) as { ok?: boolean; error?: string; needed?: string };
			if (answer.ok !== true) throw new SlackError(method, answer.error ?? "no answer", answer.needed);
			return answer as Record<string, unknown>;
		}
	}
}

/** Whether `error`, of a `fetch`, says the call never reached Slack. */
function neverSent(error: unknown): boolean {
	const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause;
	return typeof cause?.code === "string" && NEVER_SENT.has(cause.code);
}

/** The ones of `messages` after `after` and up to `last`. */
function inRange(messages: readonly SlackMessage[], after?: string, last?: string): SlackMessage[] {
	return messages.filter(
		({ ts }) => (after === undefined || later(ts, after)) && (last === undefined || !later(ts, last)),
	);
}
