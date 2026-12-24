// The end-to-end tests' world: a real Pi Roam server with this plugin and a faux model, a stand-in Slack
// (`fake-slack.ts`), a bot in Pi with its tokens saved and #general switched on. One world per case.

import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	ThingsList,
	until,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { makeThing, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionDefaultsKind } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { type BotId, BotKind, type ChannelId } from "../contract.ts";
import { FakeSlack, TOKENS } from "./fake-slack.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export const GENERAL = "C100" as ChannelId;
export const RANDOM = "C102" as ChannelId;
/** A channel with people of another organization in it. */
export const CLIENT = "C103" as ChannelId;

/**
 * The plugin's own files in a folder of their own: the repository can't be a test server's plugin, as Pi Roam's
 * built-in plugins under its `node_modules` would lie inside it.
 */
async function pluginCopy(): Promise<string> {
	const copy = await mkdtemp(join(tmpdir(), "slack-plugin-"));
	for (const name of await readdir(ROOT))
		if ((/\.(ts|tsx|json|md)$/.test(name) && name !== "package-lock.json") || name === "slack")
			await cp(join(ROOT, name), join(copy, name), { recursive: true });
	return copy;
}

/** A case's world (see the file's head). */
export class World {
	readonly slack: FakeSlack;
	readonly t: TestServer;
	readonly owner: PagePerson;
	readonly pi: WorkspaceId;
	readonly bot: BotId;
	readonly #plugin: string;

	private constructor(all: Pick<World, "slack" | "t" | "owner" | "pi" | "bot"> & { readonly plugin: string }) {
		this.slack = all.slack;
		this.t = all.t;
		this.owner = all.owner;
		this.pi = all.pi;
		this.bot = all.bot;
		this.#plugin = all.plugin;
	}

	/** A world whose channel sessions' main agent answers with `script`, in the order its requests come. */
	static async open(script: (world: { subagentModel: unknown }) => readonly string[]): Promise<World> {
		const slack = await FakeSlack.start([
			{ id: GENERAL, name: "general" },
			{ id: RANDOM, name: "random" },
			{ id: CLIENT, name: "client", is_ext_shared: true },
		]);
		process.env.PI_SLACK_API_URL = `${slack.origin}/api`;
		process.env.PI_SLACK_FILES_URL = slack.origin;
		const plugin = await pluginCopy();
		const t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
		const owner = await machineOwner(t, context);
		const pi = await t.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
		const threads = await testModelProvider(
			t,
			// Forked after the main conversation's one answer, the subagent's first request has one answer before it.
			{
				workspace: pi,
				by: owner,
				script: ["(main's)", "ready", "From the thread.", "Thread again."],
				name: "Threads",
			},
			context,
		);
		const main = await testModelProvider(
			t,
			{
				workspace: pi,
				by: owner,
				script: script({ subagentModel: { provider: threads, model: ids.model("faux-1"), thinking: "off" } }),
			},
			context,
		);
		const bot = await t.host.root(
			async (ctx) =>
				(
					await makeThing(
						await ctx.get(Things, {}),
						BotKind,
						{ workspace: pi, name: "Pi", input: {}, by: { kind: "person", person: owner.person } },
						ctx,
					)
				).thing,
			context,
		);
		const world = new World({ slack, t, owner, pi, bot, plugin });
		const defaults = await until(
			(await t.host.get(OneThing, { kind: SessionDefaultsKind.name }, context)).thing,
			(id) => id !== "",
			within("Pi's session defaults", context),
		);
		await world.asOwner(async (ctx) => {
			const ref = await ctx.get(SessionDefaultsKind.contract, {
				workspace: pi,
				thing: ids.thing(defaults, SessionDefaultsKind),
			});
			const model = { provider: main, model: ids.model("faux-1"), thinking: "off" } as const;
			await withTicks(ref, "edit")!.setFields({ model }, ctx);
		});
		await world.onBot(async (ref, ctx) => {
			const edit = withTicks(ref, "edit")!;
			await edit.setTokens(TOKENS, ctx);
			await until(ref.channels!, (channels) => channels.length === 3, within("the bot's channels", ctx));
			await edit.switchChannel({ channel: GENERAL, on: true }, ctx);
		});
		return world;
	}

	async close(): Promise<void> {
		await this.t.close(context);
		await this.slack.close();
		await rm(this.#plugin, { recursive: true, force: true });
		delete process.env.PI_SLACK_API_URL;
		delete process.env.PI_SLACK_FILES_URL;
	}

	/** Runs `fn` as the owner, over a link signed in as them. */
	async asOwner<T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
		return (await this.t.client(this.owner, context)).root(fn, context);
	}

	/** Runs `fn` on the bot's reference, as the owner holds it. */
	onBot<T>(fn: (ref: Reference<typeof BotKind.contract>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
		return this.asOwner(async (ctx) =>
			fn(await ctx.get(BotKind.contract, { workspace: this.pi, thing: this.bot }), ctx),
		);
	}

	/** #general's session, once it has one. */
	session(): Promise<SessionId> {
		return this.onBot(async (ref, ctx) => {
			const list = await until(
				ref.channels!,
				(now) => now.some((each) => each.channel === GENERAL && each.session !== null),
				within("#general's session", ctx),
			);
			return list.find((each) => each.channel === GENERAL)!.session!;
		});
	}

	/** `session`'s main conversation, as the owner reads and writes it. */
	async mainFeed(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
		const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent's row", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("its main conversation", ctx)))!;
		return ctx.get(AgentConversation, { session, conversation: main });
	}

	/** The texts of the inputs of #general's main conversation, oldest first. */
	async inputs(): Promise<string[]> {
		const session = await this.session();
		return this.asOwner(async (ctx) => {
			const feed = await this.mainFeed(session, ctx);
			const read = withTicks(feed, "read")!;
			const view = (await until(read.view, (now) => now !== null, within("the view", ctx))) as ConversationView;
			return view.entries.flatMap((entry) => {
				if (inputAuthor(entry) === undefined) return [];
				const message = entry.model?.[0];
				if (message?.role !== "user" || typeof message.content === "string") return [];
				return [message.content.map((part) => (part.type === "text" ? part.text : "")).join("")];
			});
		});
	}
}

/** The final answers' texts in a conversation's window. */
export function answers(view: ConversationView | null): string[] {
	return (view?.entries ?? []).flatMap((entry) => {
		const message = entry.model?.[0];
		if (entry.kind !== "pi.assistant" || message?.role !== "assistant") return [];
		return [message.content.map((part) => (part.type === "text" ? part.text : "")).join("")];
	});
}

/** The main agent's answer to the bridge's request for thread `root`'s subagent: the script it was given, run. */
export function spawning(root: string, model: unknown): string {
	const name = `slack-${root.replace(".", "-")}`;
	return callAnswer("codemode", {
		code: `return await tools.pi__subagents__tools__spawn({ name: ${JSON.stringify(name)}, task: "Answer with the one word: ready", context: "fork", model: ${JSON.stringify(model)}, wait: true });`,
	});
}

/** Whether `text` holds `parts` in this order. */
export function inOrder(text: string, parts: readonly string[]): boolean {
	let at = -1;
	for (const part of parts) {
		const found = text.indexOf(part, at + 1);
		if (found <= at) return false;
		at = found;
	}
	return true;
}
