// The Slack modules on their own: timestamps, what an agent's words may notify, Slack's markup read, answers split,
// the token kept to Slack's file host, rate limits waited out, and Socket Mode's connection on hand-run timers.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { commandOf, inputHeader, threadAgent, threadOfAgent, threadOfInput } from "../own.ts";
import { paragraphOf, plain } from "../slack/inbound.ts";
import { manifest, newAppUrl, SCOPES } from "../slack/manifest.ts";
import { muted } from "../slack/outbound.ts";
import { Rest, SlackError } from "../slack/rest.ts";
import { type ModeSocket, Socket, type SocketStatus } from "../slack/socket.ts";
import { later, tsAt } from "../slack/times.ts";

it("compares timestamps as numbers, to their last digit", () => {
	assert.equal(later("1700000000.000101", "1700000000.000100"), true);
	assert.equal(later("1700000000.000100", "1700000000.000100"), false);
	assert.equal(later("999999999.999999", "1700000000.000000"), false);
	assert.equal(tsAt(1_700_000_000_007), "1700000000.007000");
});

it("names a thread's subagent and an input's thread, and reads them back", () => {
	assert.equal(threadOfAgent(threadAgent("1700000000.000100")), "1700000000.000100");
	assert.equal(threadOfAgent("slack-helper"), undefined);
	const header = inputHeader("dev, thread 1.2: x]", "1700000000.000100", "1 message");
	assert.equal(threadOfInput(`${header}\n\nAnn: [Slack #a, thread 9.9: ]`), "1700000000.000100");
	assert.equal(threadOfInput("Ann: [Slack #a, thread 9.9: x]"), undefined);
	assert.equal(commandOf(" /Stop ", []), "stop");
	assert.equal(commandOf("stop it", []), undefined);
});

it("lets an agent mention a person, never a channel, everyone or a group", () => {
	const text = muted("<@U1> <!channel> <!here|here> @everyone <!subteam^S1|@devs> me@channel.com");
	assert.ok(text.startsWith("<@U1> "));
	assert.doesNotMatch(text, /<!|(^|\s)@(channel|here|everyone|devs)/);
	assert.ok(text.endsWith("me@channel.com"));
});

it("reads Slack's markup", () => {
	const text =
		"<@U1> <@U2|bo> <#C1|dev> <!here> <!subteam^S1|@devs> <https://a.b/c?d=1&amp;e> <mailto:a@b.c|a@b.c> 1 &lt; 2";
	const names = (id: string) => (id === "U1" ? "Ann" : undefined);
	assert.equal(plain(text, names), "@Ann @bo #dev @here @devs https://a.b/c?d=1&e a@b.c (mailto:a@b.c) 1 < 2");
	const self = { user: "UBOT", bot: "BBOT" };
	const line = (message: object) => paragraphOf({ ts: "1.0", user: "U1", ...message }, self, names, () => "[file]");
	assert.equal(line({ text: "<@UBOT> hi" }), "Ann (<@U1>): hi");
	assert.equal(line({ text: "x joined", subtype: "channel_join" }), undefined);
	assert.equal(line({ text: "", files: [{ name: "a" }] }), "Ann (<@U1>): [file]");
	assert.equal(line({ user: undefined, bot_id: "B1", username: "CI", text: "done" }), "CI (bot): done");
});

/** A client whose `fetch` is `answer`; every request it made in `made`. */
function client(answer: (url: string, call: number) => Response) {
	const made: { url: string; init: RequestInit | undefined }[] = [];
	const slept: number[] = [];
	const rest = new Rest({
		token: "xoxb-1",
		url: "https://slack.test/api",
		files: "https://files.slack.com",
		fetch: (async (url: string, init?: RequestInit) => {
			made.push({ url, init });
			return answer(url, made.length);
		}) as typeof fetch,
		sleep: async (ms) => void slept.push(ms),
	});
	return { rest, made, slept };
}

it("waits out a rate limit, and says Slack's refusal", async () => {
	const limited = client((_url, call) =>
		call === 1 ? new Response("", { status: 429, headers: { "retry-after": "3" } }) : Response.json({ ok: true }),
	);
	await limited.rest.call("auth.test", {});
	assert.deepEqual(limited.slept, [3000]);
	const refused = client(() => Response.json({ ok: false, error: "missing_scope", needed: "users:read" }));
	await assert.rejects(refused.rest.call("users.info", {}), (error: SlackError) => {
		assert.equal(error.code, "missing_scope");
		assert.match(error.message, /users:read/);
		return true;
	});
});

it("splits a long answer, every part in the thread", async () => {
	const { rest, made } = client(() => Response.json({ ok: true }));
	await rest.post("C1", "word ".repeat(5000), "1.000000");
	assert.equal(made.length, 3);
	for (const { init } of made) {
		const body = init!.body as URLSearchParams;
		assert.equal(body.get("thread_ts"), "1.000000");
		assert.ok(body.get("markdown_text")!.length <= 12_000);
	}
});

it("sends the token to Slack's file host alone, follows no redirect, takes no page for a file", async () => {
	const never = client(() => Response.json({}));
	for (const url of ["https://files.slack.com.evil.test/a", "http://files.slack.com/a", "https://evil.test/a", "x"])
		await assert.rejects(never.rest.download(url, 10), /not a file kept by Slack/);
	assert.equal(never.made.length, 0);
	const url = "https://files.slack.com/a.txt";
	await assert.rejects(client(() => new Response(null, { status: 302 })).rest.download(url, 10), /302/);
	const page = () => new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } });
	await assert.rejects(client(page).rest.download(url, 10), /files:read/);
	await assert.rejects(client(() => new Response("12345678901")).rest.download(url, 10), /too large/);
	assert.equal(new TextDecoder().decode(await client(() => new Response("ok")).rest.download(url, 10)), "ok");
});

it("links to a new app with every scope and Socket Mode on", () => {
	const manifest = JSON.parse(new URL(newAppUrl()).searchParams.get("manifest_json")!);
	assert.deepEqual(manifest.oauth_config.scopes.bot, SCOPES);
	assert.equal(manifest.settings.socket_mode_enabled, true);
	assert.ok(manifest.settings.event_subscriptions.bot_events.includes("app_mention"));
});

/** A connection on fake sockets and timers the test runs. */
function connection(open: () => Promise<string> = async () => "wss://x") {
	const sockets: { sent: string[]; closed: boolean; fire: (type: string, event?: unknown) => void }[] = [];
	const timers = new Map<number, { fn: () => void; ms: number }>();
	const statuses: SocketStatus[] = [];
	const events: string[] = [];
	let next = 1;
	const socket = new Socket({
		open,
		socket: () => {
			const listeners = new Map<string, (event: never) => void>();
			const fake = {
				sent: [] as string[],
				closed: false,
				fire: (type: string, event: unknown = {}) => listeners.get(type)?.(event as never),
			};
			sockets.push(fake);
			const listen = (type: string, listener: (event: never) => void) => void listeners.set(type, listener);
			return {
				send: (data: string) => void fake.sent.push(data),
				close: () => {
					fake.closed = true;
				},
				addEventListener: listen,
				on: listen,
			} as ModeSocket;
		},
		timers: {
			setTimeout: (fn, ms) => {
				timers.set(next, { fn, ms });
				return next++;
			},
			clearTimeout: (handle) => void timers.delete(handle as number),
		},
		status: (status) => statuses.push(status),
		event: (type) => events.push(type),
	});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const receive = (at: number, data: object) => sockets[at]!.fire("message", { data: JSON.stringify(data) });
	/** Runs the one timer pending; answers its time. */
	const run = async () => {
		const [[id, timer]] = [...timers] as [[number, { fn: () => void; ms: number }]];
		timers.delete(id);
		timer.fn();
		await settle();
		return timer.ms;
	};
	return { socket, sockets, timers, statuses, events, settle, receive, run };
}

it("acknowledges an envelope at once, and opens the next connection before the old one closes", async () => {
	const on = connection();
	on.socket.start();
	await on.settle();
	on.receive(0, { type: "hello", connection_info: { app_id: "A1" } });
	assert.deepEqual(on.statuses, [{ kind: "ready", app: "A1" }]);
	on.receive(0, { type: "events_api", envelope_id: "e1", payload: { event: { type: "app_mention" } } });
	assert.deepEqual(on.sockets[0]!.sent, ['{"envelope_id":"e1"}']);
	on.receive(0, { type: "disconnect", reason: "refresh_requested" });
	await on.settle();
	assert.equal(on.sockets.length, 2);
	// The old one still delivers; its close costs nothing.
	on.receive(0, { type: "events_api", envelope_id: "e2", payload: { event: { type: "app_mention" } } });
	on.sockets[0]!.fire("close", { code: 1000, reason: "" });
	on.receive(1, { type: "hello" });
	assert.equal(on.events.length, 2);
	assert.equal(on.sockets.length, 2);
	assert.equal(
		on.statuses.every((status) => status.kind === "ready"),
		true,
	);
	on.socket.stop();
	assert.equal(on.sockets[1]!.closed, true);
	assert.equal(on.timers.size, 0);
});

it("reconnects after a growing pause when dropped, and when Slack's pings stop", async () => {
	const on = connection();
	on.socket.start();
	await on.settle();
	on.sockets[0]!.fire("close", { code: 1006, reason: "" });
	assert.equal(await on.run(), 1000);
	on.sockets[1]!.fire("close", { code: 1006, reason: "" });
	assert.equal(await on.run(), 2000);
	on.receive(2, { type: "hello" });
	assert.equal(on.timers.size, 0, "no silence is counted before a ping was seen");
	on.sockets[2]!.fire("ping");
	assert.equal(await on.run(), 90_000);
	assert.equal(on.sockets[2]!.closed, true);
	assert.equal(on.statuses.at(-1)?.kind, "connecting");
	on.socket.stop();
});

it("shows a refusal and tries again slowly; an outage is no refusal", async () => {
	let error: Error = new SlackError("apps.connections.open", "invalid_auth");
	const on = connection(async () => {
		throw error;
	});
	on.socket.start();
	await on.settle();
	assert.equal(on.statuses.at(-1)?.kind, "failed");
	error = new TypeError("fetch failed");
	assert.equal(await on.run(), 60_000);
	assert.equal(on.statuses.at(-1)?.kind, "connecting");
	on.socket.stop();
});

it("keeps the manifest to paste into an app of one's own the same as the link's", async () => {
	const file = await readFile(new URL("../slack-app-manifest.json", import.meta.url), "utf8");
	const { settings, ...rest } = JSON.parse(JSON.stringify(manifest("pi-roam-slack")));
	// Slack's templates make an app org-ready, which Slack never takes back: the same manifest says so.
	assert.deepEqual(JSON.parse(file), { ...rest, settings: { ...settings, org_deploy_enabled: true } });
});

it("tries again after a lost connection, but posts nothing twice", async () => {
	const failing = (code: string, times: number) => {
		const asked: string[] = [];
		const rest = new Rest({
			token: "xoxb-1",
			url: "https://slack.test/api",
			files: "https://files.test",
			fetch: async (url) => {
				asked.push(String(url));
				if (asked.length <= times) throw new TypeError("fetch failed", { cause: { code } });
				return new Response(JSON.stringify({ ok: true }));
			},
			sleep: async () => {},
		});
		return { rest, asked };
	};
	const reaction = failing("ECONNRESET", 2);
	await reaction.rest.seen("C1", "1.000000", false);
	assert.equal(reaction.asked.length, 3);
	// It may have arrived: posting again could show the answer twice.
	const lost = failing("ECONNRESET", 1);
	await assert.rejects(lost.rest.post("C1", "answer"));
	assert.equal(lost.asked.length, 1);
	// It never left.
	const offline = failing("ENOTFOUND", 2);
	await offline.rest.post("C1", "answer");
	assert.equal(offline.asked.length, 3);
});
