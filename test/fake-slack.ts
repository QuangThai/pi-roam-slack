// A stand-in for Slack on localhost, for the tests: `apps.connections.open` and Socket Mode (hello, whatever the test
// sends in envelopes, their acknowledgements), and the Web API calls the bridge makes. The test waits on what was
// posted (`until`), never a sleep; `calls` is every Web API call, `refuse` has the next ones refused.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";
import type { SlackAttachment, SlackFile, SlackMessage } from "../slack/inbound.ts";
import { SCOPES } from "../slack/manifest.ts";
import { later } from "../slack/times.ts";

/** Its bot: the user, the bot's id, the app. */
export const BOT_USER = "UPIBOT";
export const BOT_ID = "BPIBOT";
export const APP = "A0PI";

/** Its tokens; `RESET` the same app's after a reinstall, `OTHER` another app's. */
export const TOKENS = { app: "xapp-1-A0PI-first", bot: "xoxb-first" };
export const RESET = { app: "xapp-1-A0PI-first", bot: "xoxb-reset" };
export const OTHER = { app: "xapp-1-A0OTHER-x", bot: "xoxb-other" };

/** A message or file the bridge posted: its channel, words, and the thread it went to. */
export type Posted = {
	readonly channel: string;
	readonly text: string;
	readonly thread?: string;
	readonly file?: { readonly name: string; readonly bytes: Uint8Array };
};

/** What a message carries beyond its words. */
export type Extras = {
	readonly thread?: string;
	/** Its timestamp, when the test must know it before; every later message comes after it. */
	readonly ts?: string;
	readonly files?: readonly { readonly name: string; readonly bytes: Uint8Array }[];
	readonly more?: Partial<SlackMessage>;
};

/** A channel as the stand-in knows it. */
export type FakeChannel = { id: string; name: string; is_ext_shared?: boolean };

const PEOPLE = ["Ann", "Bob", "Cy", "Dee"] as const;
/** One of its people. */
export type Person = (typeof PEOPLE)[number];

/** Person `name`'s id. */
export function idOfPerson(name: Person): string {
	return `U${name.toUpperCase()}`;
}

/** Slack on localhost (see the file's head). */
export class FakeSlack {
	readonly posted: Posted[] = [];
	readonly calls: { readonly method: string; readonly args: Record<string, string> }[] = [];
	/** The `eyes` on messages now, by timestamp. */
	readonly eyes = new Set<string>();
	/** The envelopes acknowledged. */
	readonly acknowledged: string[] = [];
	/** Asked at each file's read: the authorization sent. */
	readonly fileTokens: (string | undefined)[] = [];
	/** Methods refused: how many times yet, with which error. */
	readonly #refusals = new Map<string, { times: number; readonly error: string; readonly status: number }>();
	readonly channels: FakeChannel[];
	/** The bot token's scopes, as every answer to it says. */
	scopes: readonly string[] = SCOPES;
	readonly #http: Server;
	readonly #ws: WebSocketServer;
	readonly #sockets = new Set<WebSocket>();
	readonly #waiters = new Set<() => void>();
	readonly #messages = new Map<string, SlackMessage[]>();
	readonly #files = new Map<string, Uint8Array>();
	readonly #uploads = new Map<string, { name: string; bytes: Uint8Array }>();
	/** Previews Slack adds to a message after it was read once. */
	readonly #previews = new Map<string, SlackAttachment[]>();
	#lastTs = 0;
	#next = 1;

	private constructor(channels: FakeChannel[]) {
		this.channels = channels;
		this.#http = createServer((request, response) => void this.#answer(request, response));
		this.#ws = new WebSocketServer({ server: this.#http });
		this.#ws.on("connection", (socket) => {
			this.#sockets.add(socket);
			socket.on("close", () => this.#sockets.delete(socket));
			socket.on("message", (raw) => this.acknowledged.push(JSON.parse(String(raw)).envelope_id));
			socket.send(JSON.stringify({ type: "hello", num_connections: 1, connection_info: { app_id: APP } }));
		});
	}

	/** A stand-in listening on a free port. */
	static async start(channels: FakeChannel[]): Promise<FakeSlack> {
		const fake = new FakeSlack(channels);
		await new Promise<void>((resolve) => fake.#http.listen(0, "127.0.0.1", resolve));
		return fake;
	}

	get origin(): string {
		return `http://127.0.0.1:${(this.#http.address() as AddressInfo).port}`;
	}

	/** How many Socket Mode connections are open now. */
	get connections(): number {
		return this.#sockets.size;
	}

	/** Refuses the next `times` calls of `method` with `error` (an HTTP error with `status`). */
	refuse(method: string, error: string, times = 1, status = 200): void {
		this.#refusals.set(method, { times, error, status });
	}

	/** A message by `author` in `channel`, heard by the bot when it mentions it; answers its timestamp. */
	message(channel: string, author: Person, text: string, mention?: "mention", extras: Extras = {}): string {
		if (extras.ts !== undefined) this.#lastTs = Number(extras.ts.replace(".", ""));
		const ts = extras.ts ?? this.#newTs();
		const files = (extras.files ?? []).map(({ name, bytes }): SlackFile => {
			this.#files.set(name, bytes);
			return { name, size: bytes.length, url_private_download: `${this.origin}/files/${name}` };
		});
		const message: SlackMessage = {
			ts,
			user: idOfPerson(author),
			text: mention === undefined ? text : `<@${BOT_USER}> ${text}`,
			...(extras.thread === undefined ? {} : { thread_ts: extras.thread }),
			...(files.length === 0 ? {} : { files, subtype: "file_share" }),
			...extras.more,
		};
		this.#keep(channel, message);
		if (mention !== undefined) this.event({ type: "app_mention", channel, ...message });
		return ts;
	}

	/** Has `attachments` show on message `ts` once it was read without them, as a link's preview comes later. */
	previewLater(ts: string, attachments: SlackAttachment[]): void {
		this.#previews.set(ts, attachments);
	}

	/** Sends `event` in an envelope on every connection. */
	event(event: object): void {
		const envelope = { type: "events_api", envelope_id: `e${this.#next++}`, payload: { event } };
		for (const socket of this.#sockets) socket.send(JSON.stringify(envelope));
	}

	/** Asks every connection to refresh, as Slack does every few hours, and closes it a moment later. */
	refresh(): void {
		for (const socket of [...this.#sockets]) {
			socket.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
			setTimeout(() => socket.close(), 50);
		}
	}

	/** Resolves once `done` holds, looked at whenever something was posted or marked. */
	until(done: (posted: readonly Posted[]) => boolean): Promise<void> {
		if (done(this.posted)) return Promise.resolve();
		return new Promise((resolve) => {
			const check = () => {
				if (!done(this.posted)) return;
				this.#waiters.delete(check);
				resolve();
			};
			this.#waiters.add(check);
		});
	}

	async close(): Promise<void> {
		for (const socket of this.#sockets) socket.terminate();
		await new Promise<void>((resolve) => this.#ws.close(() => resolve()));
		this.#http.closeAllConnections();
		await new Promise<void>((resolve) => this.#http.close(() => resolve()));
	}

	#newTs(): string {
		// Two messages of one millisecond differ in their last digits.
		this.#lastTs = Math.max(this.#lastTs + 1, Date.now() * 1000);
		return `${Math.floor(this.#lastTs / 1_000_000)}.${String(this.#lastTs % 1_000_000).padStart(6, "0")}`;
	}

	#keep(channel: string, message: SlackMessage): void {
		this.#messages.set(channel, [...(this.#messages.get(channel) ?? []), message]);
	}

	#changed(): void {
		for (const check of [...this.#waiters]) check();
	}

	async #answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const parts: Buffer[] = [];
		for await (const part of request) parts.push(part as Buffer);
		const body = Buffer.concat(parts);
		const path = new URL(request.url ?? "/", this.origin).pathname;
		const token = request.headers.authorization?.replace("Bearer ", "");
		if (path.startsWith("/files/")) {
			this.fileTokens.push(token);
			const bytes = this.#files.get(path.slice("/files/".length));
			response.writeHead(bytes === undefined ? 404 : 200);
			response.end(bytes);
			return;
		}
		if (path.startsWith("/upload/")) {
			this.#uploads.get(path.slice("/upload/".length))!.bytes = new Uint8Array(body);
			response.end("OK");
			return;
		}
		const method = path.slice("/api/".length);
		const args = Object.fromEntries(new URLSearchParams(body.toString("utf8")));
		this.calls.push({ method, args });
		const json = (value: object, status = 200) => {
			response.writeHead(status, {
				"content-type": "application/json",
				"retry-after": "0",
				"x-oauth-scopes": this.scopes.join(","),
			});
			response.end(JSON.stringify(value));
		};
		const refusal = this.#refusals.get(method);
		if (refusal !== undefined && refusal.times > 0) {
			refusal.times--;
			return json({ ok: false, error: refusal.error }, refusal.status);
		}
		const wanted = method === "apps.connections.open" ? "app" : "bot";
		if (![TOKENS, RESET, OTHER].some((each) => each[wanted] === token))
			return json({ ok: false, error: "invalid_auth" });
		json({ ok: true, ...this.#result(method, args, token!) });
		this.#changed();
	}

	/** What `method` answers beside `ok`. */
	#result(method: string, args: Record<string, string>, token: string): object {
		const other = token === OTHER.bot;
		switch (method) {
			case "apps.connections.open":
				return { url: `${this.origin.replace("http", "ws")}/link` };
			case "auth.test":
				return other
					? { team_id: "T1", team: "Test team", user_id: "UOTHER", user: "other", bot_id: "BOTHER" }
					: { team_id: "T1", team: "Test team", user_id: BOT_USER, user: "pi", bot_id: BOT_ID };
			case "bots.info":
				// The stand-in's connections all say `APP`: the other bot's app is left unsaid.
				return { bot: other ? {} : { app_id: APP } };
			case "users.conversations":
				return { channels: other ? [] : this.channels };
			case "conversations.info":
				return { channel: this.channels.find((each) => each.id === args.channel) };
			case "users.info": {
				const name = PEOPLE.find((each) => idOfPerson(each) === args.user);
				return { user: { name: args.user, profile: { display_name: name ?? "" } } };
			}
			case "conversations.history":
			case "conversations.replies":
				return this.#read(method, args);
			case "chat.postMessage":
				this.#post(args.channel!, args.markdown_text ?? "", args.thread_ts);
				return { ts: "1.000000" };
			case "reactions.add":
				this.eyes.add(args.timestamp!);
				return {};
			case "reactions.remove":
				this.eyes.delete(args.timestamp!);
				return {};
			case "files.getUploadURLExternal": {
				const id = `F${this.#next++}`;
				this.#uploads.set(id, { name: args.filename!, bytes: new Uint8Array() });
				return { upload_url: `${this.origin}/upload/${id}`, file_id: id };
			}
			case "files.completeUploadExternal": {
				const [file] = JSON.parse(args.files!) as { id: string }[];
				this.#post(args.channel_id!, args.initial_comment ?? "", args.thread_ts, this.#uploads.get(file!.id));
				return {};
			}
			default:
				throw new Error(`the stand-in has no ${method}`);
		}
	}

	/** A page of a channel's own messages (newest first), or of a thread's (its first message, then oldest first). */
	#read(method: string, { channel, ts: root, oldest, latest, limit, cursor }: Record<string, string>): object {
		const all = (this.#messages.get(channel!) ?? []).filter((each) =>
			method === "conversations.history"
				? each.thread_ts === undefined
				: each.ts === root || each.thread_ts === root,
		);
		const inside = all.filter(
			(each) =>
				(oldest === undefined || !later(oldest, each.ts) || (root !== undefined && each.ts === root)) &&
				(latest === undefined || !later(each.ts, latest)),
		);
		if (method === "conversations.history") inside.reverse();
		const from = Number(cursor ?? "0");
		const to = from + Number(limit);
		const page = inside.slice(from, to);
		for (const each of page) {
			const attachments = this.#previews.get(each.ts);
			if (attachments === undefined) continue;
			this.#previews.delete(each.ts);
			const kept = this.#messages.get(channel!)!;
			kept[kept.findIndex((one) => one.ts === each.ts)] = { ...each, attachments };
		}
		const more = to < inside.length;
		return { messages: page, has_more: more, response_metadata: { next_cursor: more ? String(to) : "" } };
	}

	#post(channel: string, text: string, thread?: string, file?: Posted["file"]): void {
		this.posted.push({
			channel,
			text,
			...(thread === undefined ? {} : { thread }),
			...(file === undefined ? {} : { file }),
		});
		this.#keep(channel, {
			ts: this.#newTs(),
			user: BOT_USER,
			bot_id: BOT_ID,
			text,
			...(thread === undefined ? {} : { thread_ts: thread }),
		});
	}
}
