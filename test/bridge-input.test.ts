// The bridge end to end, what a mention sends (`world.ts`): everything written since the last one, oldest first, no
// command and none of the bot's own words; what a message shares, its preview though it comes late; its files, saved on
// the session's machine; what was missed while there was no connection. Also what an agent sends: a file, to the thread.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, it } from "node:test";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { SlackRelay } from "../own.ts";
import { BOT_USER, TOKENS } from "./fake-slack.ts";
import { GENERAL, inOrder, World } from "./world.ts";

let world: World;
afterEach(() => world?.close());

it("sends what was written since the last mention, oldest first", async () => {
	world = await World.open(() => ["One.", "Two."]);
	const { slack } = world;
	slack.message(GENERAL, "Ann", "early");
	slack.message(GENERAL, "Bob", "me &amp; you, <@UCY>: <https://example.com|this>");
	slack.message(GENERAL, "Dee", "what do you think?", "mention");
	await slack.until((all) => all.length === 1);
	const status = slack.message(GENERAL, "Ann", "status", "mention");
	await slack.until((all) => all.length === 2);
	assert.match(slack.posted[1]!.text, /Working: no/);
	assert.equal(slack.posted[1]!.thread, status);
	slack.message(GENERAL, "Bob", "later");
	slack.message(GENERAL, "Bob", "and now?", "mention");
	await slack.until((all) => all.length === 3);
	const [first, second, ...rest] = await world.inputs();
	assert.equal(rest.length, 0, "a message without a mention starts nothing");
	assert.ok(
		inOrder(first!, [
			"[Slack #general, thread ",
			"3 messages of the channel",
			"Ann (<@UANN>): early",
			"Bob (<@UBOB>): me & you, @Cy: this (https://example.com)",
			"Dee (<@UDEE>): what do you think?",
		]),
		first,
	);
	assert.equal(first!.includes(BOT_USER), false, first);
	assert.ok(inOrder(second!, ["2 messages", "since you were last mentioned", "): later", "): and now?"]), second);
	for (const old of ["early", "status", "One."]) assert.equal(second!.includes(old), false, `${old} in ${second}`);
});

it("sends what a message shares, waiting for a linked message's preview", async () => {
	world = await World.open(() => ["One."]);
	const { slack } = world;
	slack.message(GENERAL, "Ann", "look", undefined, {
		more: { attachments: [{ author_name: "Client", text: "Is <@UCY> right?\nPlease check." }] },
	});
	const linked = slack.message(
		GENERAL,
		"Ann",
		"how do I answer <https://team.slack.com/archives/C1/p1700000000000100>?",
		"mention",
	);
	slack.previewLater(linked, [{ author_name: "Client", text: "The total is wrong." }]);
	await slack.until((all) => all.length === 1);
	const [input] = await world.inputs();
	assert.ok(
		inOrder(input!, [
			"[shared here, Client]\n> Is @Cy right?\n> Please check.",
			"how do I answer https://team.slack.com",
			"> The total is wrong.",
		]),
		input,
	);
});

it("saves a mention's files on the session's machine, the token sent to Slack's file host only", async () => {
	world = await World.open(() => ["One."]);
	const { slack } = world;
	slack.message(GENERAL, "Ann", "look at this", "mention", {
		files: [{ name: "notes.txt", bytes: new TextEncoder().encode("hello from a file") }],
	});
	await slack.until((all) => all.length === 1);
	const [input] = await world.inputs();
	const path = /\[attachment: notes\.txt, saved at ([^\]]+)\]/.exec(input!)?.[1];
	assert.ok(path, input);
	assert.equal(await readFile(path, "utf8"), "hello from a file");
	assert.deepEqual(slack.fileTokens, [TOKENS.bot]);
});

it("catches up on a mention missed while offline, in the channel and in a thread, and on no other", async () => {
	world = await World.open(() => ["One.", "Two.", "ok"]);
	const { slack } = world;
	const first = slack.message(GENERAL, "Ann", "Hi bot!", "mention");
	await slack.until((all) => all.length === 1);
	const enable = (enabled: boolean, kind: string) =>
		world.onBot(async (ref, ctx) => {
			await withTicks(ref, "edit")!.setEnabled({ enabled }, ctx);
			await until(ref.status!, (status) => status.kind === kind, within(kind, ctx));
		});
	await enable(false, "off");
	// The bot says off at once; what it hears until its connection closed, it still takes.
	await eventually(
		async () => slack.connections,
		(open) => open === 0,
	);
	slack.message(GENERAL, "Bob", "while you were away");
	const missed = slack.message(GENERAL, "Bob", "are you there?", "mention");
	slack.message(GENERAL, "Ann", "you missed this one", "mention", { thread: first });
	await enable(true, "connected");
	await slack.until((all) => all.length === 2 && slack.eyes.size === 1);
	assert.deepEqual(slack.posted[1], { channel: GENERAL, text: "Two.", thread: missed });
	const inputs = await eventually(
		() => world.inputs(),
		(all) => all.length === 3,
	);
	assert.ok(inOrder(inputs[1]!, ["): while you were away", "): are you there?"]), inputs[1]);
	// The thread's: its subagent is asked for.
	assert.ok(inputs[2]!.includes(`slack-${first.replace(".", "-")}`), inputs[2]);
	// A routine refresh delivers nothing again.
	slack.refresh();
	await slack.until(() => slack.calls.filter((call) => call.method === "apps.connections.open").length === 3);
	assert.equal((await world.inputs()).length, 3);
});

it("posts a file an agent sends to the channel, with no mention of everyone", async () => {
	world = await World.open(() => ["One."]);
	const { slack } = world;
	slack.message(GENERAL, "Ann", "Hi bot!", "mention");
	await slack.until((all) => all.length === 1);
	const session = await world.session();
	const data = new TextEncoder().encode("a,b\n1,2\n");
	// As the session's worker does for its agent's send_file.
	const sending = (ctx: Ctx<PiRoamPrincipal>) =>
		ctx
			.get(SlackRelay, { session })
			.then((relay) =>
				relay.sendFile(
					{ conversation: "1" as ConversationKey, name: "table.csv", data, text: "<!channel> here" },
					ctx,
				),
			);
	const sent = await world.t.host.root(sending, context, { principal: { kind: "worker", session } });
	assert.deepEqual(sent, { channel: GENERAL });
	const file = slack.posted[1]!;
	assert.deepEqual([file.file?.name, [...file.file!.bytes]], ["table.csv", [...data]]);
	assert.equal(file.text.includes("<!channel>"), false);
});

it("takes the eyes off a question an earlier connection marked", async () => {
	world = await World.open(() => ["One."]);
	const { slack } = world;
	slack.message(GENERAL, "Ann", "Hi bot!", "mention");
	await slack.until((all) => all.length === 1 && slack.eyes.size === 0);
	const session = await world.session();
	// Marked before a restart: the bridge remembers nothing of it, the run's report names the question.
	const old = slack.message(GENERAL, "Ann", "asked before the restart");
	slack.eyes.add(old);
	const report = {
		conversation: "1" as ConversationKey,
		main: true,
		thread: old,
		end: { kind: "quiet" },
	} as const;
	const ending = async (ctx: Ctx<PiRoamPrincipal>) => (await ctx.get(SlackRelay, { session })).ended(report, ctx);
	await world.t.host.root(ending, context, { principal: { kind: "worker", session } });
	await slack.until(() => slack.eyes.size === 0);
});

/** What `read` answers once `done` holds for it. */
async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
	for (;;) {
		const value = await read();
		if (done(value)) return value;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}
