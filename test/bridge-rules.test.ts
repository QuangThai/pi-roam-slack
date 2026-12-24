// The bridge end to end, where it keeps out and how it stands (`world.ts`): no channel switched off or shared with
// another organization; bots only a few times in a row; stop; a failure said in the thread; refused tokens shown;
// new tokens of the same bot keep its channels, another bot's start over.

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { until, withTicks } from "@earendil-works/pi-roam/v1";
import { within } from "@earendil-works/pi-roam/v1/testing";
import { OTHER, RESET, TOKENS } from "./fake-slack.ts";
import { CLIENT, GENERAL, RANDOM, World } from "./world.ts";

let world: World;
afterEach(() => world?.close());

it("answers in no channel switched off or shared with another organization, also one shared since", async () => {
	world = await World.open(() => ["One.", "Two."]);
	const { slack } = world;
	await world.onBot(async (ref, ctx) => {
		const edit = withTicks(ref, "edit")!;
		await assert.rejects(edit.switchChannel({ channel: CLIENT, on: true }, ctx));
		await edit.switchChannel({ channel: RANDOM, on: true }, ctx);
	});
	slack.channels.find((each) => each.id === RANDOM)!.is_ext_shared = true;
	slack.message(CLIENT, "Ann", "Anyone?", "mention");
	slack.message(RANDOM, "Ann", "Anyone?", "mention");
	slack.message(GENERAL, "Ann", "Hi bot!", "mention");
	await slack.until((all) => all.length === 1);
	await world.onBot(async (ref, ctx) => {
		await withTicks(ref, "edit")!.switchChannel({ channel: GENERAL, on: false }, ctx);
	});
	slack.message(GENERAL, "Ann", "Still there?", "mention");
	// On again, its answer is the next one posted: nothing was sent meanwhile.
	await world.onBot(async (ref, ctx) => {
		await withTicks(ref, "edit")!.switchChannel({ channel: GENERAL, on: true }, ctx);
	});
	slack.message(GENERAL, "Ann", "And now?", "mention");
	await slack.until((all) => all.length === 2);
	assert.deepEqual(
		slack.posted.map((each) => [each.channel, each.text]),
		[
			[GENERAL, "One."],
			[GENERAL, "Two."],
		],
	);
});

it("answers other bots three times in a row, then says it waits for a person", async () => {
	world = await World.open(() => ["1", "2", "3", "4"]);
	const { slack } = world;
	const beep = { more: { bot_id: "BOTHER", user: "UOTHERBOT", username: "Other" } };
	for (let turn = 1; turn <= 4; turn++) {
		slack.message(GENERAL, "Ann", "beep", "mention", beep);
		await slack.until((all) => all.length === turn);
	}
	assert.match(slack.posted[3]!.text, /Not answering more bots/);
	slack.message(GENERAL, "Ann", "a person", "mention");
	await slack.until((all) => all.length === 5);
	assert.equal(slack.posted[4]!.text, "4");
});

it("says in the thread why a question couldn't be taken", async () => {
	world = await World.open(() => ["One."]);
	const { slack } = world;
	slack.refuse("conversations.history", "missing_scope");
	const asked = slack.message(GENERAL, "Ann", "Hi bot!", "mention");
	await slack.until((all) => all.length === 1);
	assert.match(slack.posted[0]!.text, /couldn't take this question: .*missing_scope/);
	assert.equal(slack.posted[0]!.thread, asked);
});

it("answers a stop when nothing runs", async () => {
	world = await World.open(() => ["One."]);
	const { slack } = world;
	const asked = slack.message(GENERAL, "Ann", "/Stop", "mention");
	await slack.until((all) => all.length === 1);
	assert.deepEqual(slack.posted, [{ channel: GENERAL, text: "Nothing is running.", thread: asked }]);
});

it("shows which token Slack refused", async () => {
	world = await World.open(() => []);
	const refused = (tokens: typeof TOKENS, why: string) =>
		world.onBot(async (ref, ctx) => {
			await withTicks(ref, "edit")!.setTokens(tokens, ctx);
			await until(ref.status!, (status) => status.kind === "failed" && status.why === why, within(why, ctx));
		});
	await refused({ ...TOKENS, bot: "xoxb-wrong" }, "bot-token");
	await refused({ ...TOKENS, app: "xapp-wrong" }, "app-token");
});

it("names the permissions the app was not given", async () => {
	world = await World.open(() => []);
	world.slack.scopes = ["channels:history", "chat:write", "commands"];
	await world.onBot(async (ref, ctx) => {
		await withTicks(ref, "edit")!.setTokens(RESET, ctx);
		const status = await until(ref.status!, (now) => now.kind === "failed", within("the missing scopes", ctx));
		assert.ok(status.kind === "failed" && status.why === "scopes");
		assert.match(status.detail, /app_mentions:read.*users:read/);
		assert.doesNotMatch(status.detail, /chat:write/);
	});
});

it("keeps its channels for new tokens of the same bot, and starts over for another bot's", async () => {
	world = await World.open(() => ["One.", "Two."]);
	const { slack } = world;
	slack.message(GENERAL, "Ann", "Hi bot!", "mention");
	await slack.until((all) => all.length === 1);
	const session = await world.session();
	const save = (tokens: typeof TOKENS, user: string) =>
		world.onBot(async (ref, ctx) => {
			await withTicks(ref, "edit")!.setTokens(tokens, ctx);
			await until(
				ref.status!,
				(status) => status.kind === "connected" && status.user === user,
				within(`connected as ${user}`, ctx),
			);
		});
	await save(RESET, "pi");
	assert.equal(await world.session(), session);
	await save(OTHER, "other");
	await save(TOKENS, "pi");
	await world.onBot(async (ref, ctx) => {
		const off = (list: readonly { on: boolean }[]) => list.length === 3 && list.every((each) => !each.on);
		await until(ref.channels!, off, within("every channel off", ctx));
	});
});
