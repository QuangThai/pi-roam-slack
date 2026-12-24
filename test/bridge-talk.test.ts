// The bridge end to end, how a talk goes (`world.ts`): a mention makes the channel's session and is answered in the
// thread under it; two questions at once are each answered under their own; a mention in that thread has the main agent
// spawn the thread's subagent, whose answers are posted there (its "ready" and the main agent's "ok" stay in Pi); what
// people write in Pi stays there; another plugin's input is answered in the channel; NO_REPLY posts nothing.

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	plugin as pluginOf,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { callAnswer, within } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { tsAt } from "../slack/times.ts";
import { answers, GENERAL, inOrder, spawning, World } from "./world.ts";

let world: World;
afterEach(() => world?.close());

/** What was posted, by thread and words. */
const posted = () => world.slack.posted.map(({ thread, text }) => [thread, text]);

it("answers a mention in the thread under it, and a mention in that thread by a subagent", async () => {
	const root = tsAt(Date.now() + 3_600_000);
	world = await World.open(({ subagentModel }) => ["From the channel.", spawning(root, subagentModel), "ok"]);
	const { slack } = world;
	slack.message(GENERAL, "Ann", "Hi bot!", "mention", { ts: root });
	await slack.until((all) => all.length === 1);
	assert.deepEqual(posted(), [[root, "From the channel."]]);

	slack.message(GENERAL, "Ann", "Tell me more", "mention", { thread: root });
	await slack.until((all) => all.length === 2);
	assert.deepEqual(posted()[1], [root, "From the thread."]);
	// The thread's next mention goes to its subagent at once: the main agent hears nothing of it.
	slack.message(GENERAL, "Bob", "And this?", "mention", { thread: root });
	await slack.until((all) => all.length === 3 && slack.eyes.size === 0);
	assert.deepEqual(posted()[2], [root, "Thread again."]);
	const inputs = await world.inputs();
	assert.equal(inputs.length, 2, "the question and the bridge's request");
	assert.equal(inputs[1]!.includes("Tell me more"), false);
});

it("answers questions asked at once each under its own", async () => {
	// The first works for a while, so the others wait at once: Pi's harness would take them into one run.
	const slow = callAnswer("codemode", { code: "await new Promise((done) => setTimeout(done, 3000)); return 1;" });
	world = await World.open(() => [slow, "First.", "Second.", "Third."]);
	const { slack } = world;
	const one = slack.message(GENERAL, "Ann", "One?", "mention");
	const two = slack.message(GENERAL, "Bob", "Two?", "mention");
	const three = slack.message(GENERAL, "Cy", "Three?", "mention");
	await slack.until((all) => all.length === 3 && slack.eyes.size === 0);
	assert.deepEqual(posted(), [
		[one, "First."],
		[two, "Second."],
		[three, "Third."],
	]);
	const inputs = await world.inputs();
	assert.ok(inOrder(inputs[0]!, [`thread ${one}`, "Ann (<@UANN>): One?"]), inputs[0]);
	assert.ok(inOrder(inputs[1]!, [`thread ${two}`, "Bob (<@UBOB>): Two?"]), inputs[1]);
	assert.equal(inputs[1]!.includes("One?"), false, inputs[1]);
});

it("keeps in Pi what people write there, and answers another plugin's input in the channel, NO_REPLY nowhere", async () => {
	world = await World.open(() => ["Hello.", "Only in Pi.", "NO_REPLY", "News.", "Bye."]);
	const { slack } = world;
	slack.message(GENERAL, "Ann", "Hi bot!", "mention");
	await slack.until((all) => all.length === 1);
	const session = await world.session();
	/** Waits for the main agent's answer `text`. */
	const answered = (text: string) =>
		world.asOwner(async (ctx) => {
			const read = withTicks(await world.mainFeed(session, ctx), "read")!;
			const has = (view: unknown) => answers(view as ConversationView | null).includes(text);
			await until(read.view, has, within(text, ctx));
		});
	await world.asOwner(async (ctx) => {
		const feed = withTicks(await world.mainFeed(session, ctx), "send")!;
		await feed.submit({ parts: ["From Pi"], whenBusy: "steer", requestId: uuidv7() }, ctx);
	});
	await answered("Only in Pi.");
	const schedule = (requestId: string) =>
		world.t.host.root(async (ctx) => {
			const author = { kind: "plugin", plugin: pluginOf("acme.automation").name, name: "Schedule" } as const;
			await (await ctx.get(SessionControl, { session })).send({ text: "Check the news", author, requestId }, ctx);
		}, context);
	await schedule("one");
	await answered("NO_REPLY");
	await schedule("two");
	await slack.until((all) => all.length === 2);
	const last = slack.message(GENERAL, "Ann", "Thanks", "mention");
	await slack.until((all) => all.length === 3);
	assert.deepEqual(posted().slice(1), [
		[undefined, "News."],
		[last, "Bye."],
	]);
});
