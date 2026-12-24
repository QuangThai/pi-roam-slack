// The bridge on the server (`SlackBridge`, one per Pi): the bots' rows, one live link to Slack per bot switched on with
// its tokens, and the way of each message.
//
// - A mention in a channel switched on goes to that channel's session (made in the bot's workspace for the bot's maker
//   at the channel's first mention, made anew when it was archived or removed), as the plugin's input, authored by the
//   writer's name. Questions wait for each other there, one run each; the run's answer comes back through the session's
//   worker (`SlackRelay`), which says whose thread it answers, and is posted in the thread under that question.
// - A mention in a thread whose question the session still works on joins that question. In any other thread it goes to
//   the thread's subagent. Server code can't start a subagent (the subagent tools are the agents' own), so at a thread's
//   first such mention the bridge asks the main agent, as "Slack bridge", to spawn one named `slack-<thread>`, forked
//   from its conversation as it was before that request (or wake it, when one of that name is there already). Its first
//   answer (a "ready") names its conversation: the bridge keeps it on the thread's row, posts nothing of it, and sends
//   the thread's messages queued meanwhile. A request with no answer within `SETUP_RETRY_MS` is asked again at the
//   thread's next mention.
// - What a mention sends is read from Slack, not from its event: everything written there since the bot was last
//   mentioned (its cursor), what was shared or previewed in it included.
// - Work for one channel and its threads is taken one at a time, so a channel's first mentions make one session and
//   reach it in order.
// - A channel with people of another organization (Slack Connect) is never answered in, also when it became one later.
//
// What a bot knows is its workspace's and bot user's: tokens of another one start it over (its channels, their switches,
// its threads' subagents dropped; the sessions made stay in Pi, no longer bridged), new tokens of the same one keep all.
//
// The tokens are read from Secrets only to connect; the rows keep Secrets' name for them, never the value. Slack's
// addresses are its own unless `PI_SLACK_API_URL` and `PI_SLACK_FILES_URL` name others (a test's stand-in).

import { randomBytes } from "node:crypto";
import {
	bool,
	type Ctx,
	type EpochMs,
	epochNow,
	eq,
	type FacetHost,
	invalid,
	opt,
	PersonId,
	type PiRoamPrincipal,
	query,
	reportError,
	reportWarning,
	type SessionId,
	SessionId as SessionIdSchema,
	sessionOf,
	str,
	type Tx,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey, InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { makeWorkspace, ServerRuntime, Things, WebSocket } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, type MachineHost, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { SAID_MAX, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { type BotChannel, BotId, type BotStatus, type ChannelId } from "./contract.ts";
import { type BotView, SlackBridge } from "./own.server.ts";
import {
	authorName,
	BRIDGE_NAME,
	type Bridge,
	type Command,
	commandOf,
	FILE_BYTES_MAX,
	FILES_MAX,
	inputHeader,
	type RunEnded,
	type RunReport,
	SlackWorker,
	threadAgent,
	threadOfAgent,
} from "./own.ts";
import { slackPlugin } from "./plugin.ts";
import { safeName } from "./slack/files.ts";
import {
	authorOf,
	fileName,
	filesOf,
	isBot,
	isOwn,
	mentions,
	paragraphOf,
	peopleOf,
	previewMissing,
	type SlackFile,
	type SlackMention,
	type SlackMessage,
	wordsWithout,
} from "./slack/inbound.ts";
import { type KnownChannel, Link, type LinkStatus, type Tokens } from "./slack/link.ts";
import { API_URL, FILES_HOST, type Messages, type Range, SlackError } from "./slack/rest.ts";
import { GLOBAL_TIMERS, type ModeSocket } from "./slack/socket.ts";
import { later, tsAt } from "./slack/times.ts";

/** How many bots the bridge reads at most (one Pi has a few). */
const BOTS_MAX = 500;

/** How many channel rows the bridge reads at most (one per channel switched on or off once). */
const CHANNELS_MAX = 10_000;

/** How long a request to start a thread's subagent waits for its answer before the thread's next mention asks again. */
const SETUP_RETRY_MS = 3 * 60_000;

/** The most messages a batch holds: the newest, the earlier ones left out (said in its header). */
const BATCH_MAX = 200;

/** How many messages a channel's first batch holds when it has no cursor. */
const FIRST_BATCH = 50;

/** How long a linked Slack message's preview is waited for when the mention has none yet. */
const PREVIEW_WAIT_MS = 2_000;

/** How many threads a catch-up looks into, the ones mentioned in last, and how old their last mention may be. */
const CATCH_UP_THREADS = 30;
const CATCH_UP_AGE_MS = 7 * 24 * 60 * 60_000;

/** Runs bots may start in a row in one channel or thread before a person writes there. */
const MAX_BOT_TURNS = 3;

/** The thread column of a channel's own cursor. */
const CHANNEL_ITSELF = "";

/** A conversation's key as a column (the schema's pattern is the arguments'). */
const ConversationColumn = str<ConversationKey>();

/** A channel's id as a column: a table column takes no length or pattern (the schema's is the arguments'). */
const ChannelColumn = str<ChannelId>();

/** One row per bot: where its sessions are made and for whom, its tokens in Secrets (`""`: none), its switch. */
const Bots = slackPlugin.table("bots", {
	version: 1,
	columns: { bot: BotId, workspace: WorkspaceId, owner: opt(PersonId), token: str(), enabled: bool() },
	key: ["bot"],
});

/** One row per channel of a bot switched on (or on once): whether it is on, and its session once made. */
const Channels = slackPlugin.table("channels", {
	version: 1,
	columns: { bot: BotId, channel: ChannelColumn, on: bool(), session: opt(SessionIdSchema) },
	key: ["bot", "channel"],
});

/**
 * One row per thread (by its first message's timestamp) with a subagent: the session it is of, and its conversation
 * once its first answer named it.
 */
const Threads = slackPlugin.table("threads", {
	version: 1,
	columns: {
		bot: BotId,
		channel: ChannelColumn,
		thread: str(),
		session: SessionIdSchema,
		conversation: opt(ConversationColumn),
	},
	key: ["bot", "channel", "thread"],
});

/** One row per bot: whom its channel and thread rows belong to, `<workspace>:<bot user>` (`adopt`). */
const Apps = slackPlugin.table("apps", {
	version: 1,
	columns: { bot: BotId, identity: str() },
	key: ["bot"],
});

/**
 * One row per channel (`thread` empty) or thread a bot answers in: the message its last batch ended with (the mention
 * it answered), or where it started listening (a channel switched on). The next batch is what was written after it.
 */
const Cursors = slackPlugin.table("cursors", {
	version: 1,
	columns: { bot: BotId, channel: ChannelColumn, thread: str(), after: str() },
	key: ["bot", "channel", "thread"],
});

/** A channel row as the bridge keeps it in memory. */
type ChannelRow = {
	readonly bot: BotId;
	readonly channel: ChannelId;
	readonly on: boolean;
	readonly session?: SessionId;
};

/** Where a mention was written: channel `channel`, in the thread under message `root` (`undefined`: the channel itself). */
type Place = { readonly channel: KnownChannel; readonly root: string | undefined };

/** An input for a session: the mention it ends with, who wrote that one, its text. */
type Input = { readonly id: string; readonly author: string; readonly text: string };

/** A bot's live link and what the bridge keeps beside it, in memory. */
type Running = {
	readonly link: Link;
	/** Secrets' name of the tokens it connected with: another one connects anew. */
	readonly secret: string;
	/** Per channel, the threads of the questions its session was sent and hasn't answered, the one under way first. */
	readonly asked: Map<string, string[]>;
	/** Per thread, the mentions marked as seen until they are answered. */
	readonly seen: Map<string, string[]>;
	/** The threads whose subagent was asked for, and when. */
	readonly awaiting: Map<string, EpochMs>;
	/** The inputs of each such thread waiting for its subagent. */
	readonly pending: Map<string, Input[]>;
	/** Per channel or thread, the runs bots started in a row since a person last mentioned the bot there. */
	readonly botTurns: Map<string, { turns: number; noticed: boolean }>;
	/** The mentions that couldn't be taken (said there): a catch-up leaves them. */
	readonly failed: Set<string>;
};

const OFF: BotStatus = { kind: "off" };
const NO_TOKEN: BotStatus = { kind: "no-token" };
const CONNECTING: BotStatus = { kind: "connecting", detail: "" };

/** Serves `SlackBridge` on `host`. */
export function serveBridge(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SlackBridge, (_params, self) => {
		const bots = self.table(Bots);
		const channels = self.table(Channels);
		const threads = self.table(Threads);
		const apps = self.table(Apps);
		const cursors = self.table(Cursors);
		/**
		 * Bot `bot`'s rows taken for `identity` in `tx`: those of another one are dropped (their sessions stay in Pi, no
		 * longer bridged), the same one's kept (new tokens).
		 */
		const adopt = async (tx: Tx, bot: BotId, identity: string): Promise<void> => {
			const now = await tx.get(apps, { bot });
			if (now?.identity === identity) return;
			if (now !== undefined) dropPlaces(tx, bot);
			tx.put(apps, { bot, identity });
		};
		const dropPlaces = (tx: Tx, bot: BotId) => {
			tx.deleteWhere(channels, (row) => eq(row.bot, bot));
			tx.deleteWhere(threads, (row) => eq(row.bot, bot));
			tx.deleteWhere(cursors, (row) => eq(row.bot, bot));
		};
		// Windows over every row: a Pi has a few bots, and a row per channel switched once.
		const botRows = self.query(bots, query(Bots), BOTS_MAX);
		const channelRows = self.query(channels, query(Channels), CHANNELS_MAX);
		const secrets = self.get(Secrets, {});
		const runtime = self.registry(ServerRuntime);
		const machines = self.registry(MachineConnections);
		const statuses = self.writable<Readonly<Record<string, BotStatus>>>({});
		const known = self.writable<Readonly<Record<string, readonly KnownChannel[]>>>({});
		/** Each connected bot's Slack app id. */
		const appIds = self.writable<Readonly<Record<string, string>>>({});
		const links = self.open(
			async () => new Map<BotId, Running>(),
			(running) => {
				for (const run of running.values()) run.link.stop();
				running.clear();
			},
		);
		/** The channel rows in memory: by bot and channel, and the bridged ones by session. */
		let byChannel = new Map<string, ChannelRow>();
		let bySession = new Map<SessionId, ChannelRow>();
		/** The attempt's context, for work no call carries (a mention from Slack), once live. */
		const live = new Promise<Ctx<PiRoamPrincipal>>((resolve) =>
			self.onLive(async (ctx) => {
				resolve(ctx);
				await untilAborted(ctx);
			}),
		);
		/** Reports `work`'s failure as `what`: nobody waits for it. */
		const unawaited = (what: string, work: Promise<unknown>) =>
			void work.catch(async (error: unknown) => reportError(what, error, await live));

		const setStatus = (bot: BotId, status: BotStatus | undefined) => {
			const next = { ...statuses.value };
			if (status === undefined) delete next[bot];
			else next[bot] = status;
			statuses.set(next);
		};

		/** Runs `fn` as the server (the only caller `SessionControl` and the things layer's makes take from here). */
		const asServer = <T>(fn: (root: Ctx<PiRoamPrincipal>) => Promise<T>, ctx: Ctx<PiRoamPrincipal>) =>
			runtime.value.host.root(fn, ctx);

		/** Channel `channel`'s session for bot `bot`: the one it has while it is live, else a new one. */
		const sessionFor = (bot: BotId, channel: KnownChannel, ctx: Ctx<PiRoamPrincipal>): Promise<SessionId> =>
			asServer(async (root) => {
				// Cast: a channel's id as Slack sent it.
				const id = channel.id as ChannelId;
				const things = await root.get(Things, {});
				const [row, owner] = await self.tx(
					async (tx) => [await tx.get(channels, { bot, channel: id }), await tx.get(bots, { bot })] as const,
					root,
				);
				if (owner === undefined) throw invalid("args", `slack: no bot ${bot}`);
				if (row?.session !== undefined) {
					const [state] = await things.archivedOf({ workspaces: [row.session] }, root);
					if (state !== undefined && !state.archived) return row.session;
				}
				const by =
					owner.owner === undefined
						? ({ kind: "thing", thing: bot } as const)
						: ({ kind: "person", person: owner.owner } as const);
				const name = channel.name === "" ? `Slack ${channel.id}` : `#${channel.name}`;
				const { workspace } = await makeWorkspace(
					things,
					SessionWorkspace,
					{ workspace: owner.workspace, name, input: {}, by },
					root,
				);
				const session = sessionOf(workspace);
				await self.tx(async (tx) => tx.update(channels, { bot, channel: id }, { session }), root);
				return session;
			}, ctx);

		/** Sends `input` (or the bridge's own `text`) to `conversation` of `session` (the main one when undefined). */
		const send = (
			session: SessionId,
			conversation: ConversationKey | undefined,
			input: {
				readonly text: string;
				readonly author: InputAuthor;
				readonly requestId: string;
				readonly steer: boolean;
			},
			ctx: Ctx<PiRoamPrincipal>,
		) =>
			asServer(
				async (root) =>
					(await root.get(SessionControl, { session })).send(
						{
							...(conversation === undefined ? {} : { conversation }),
							text: input.text.slice(0, SAID_MAX),
							author: input.author,
							requestId: input.requestId,
							whenBusy: input.steer ? "steer" : "followUp",
						},
						root,
					),
				ctx,
			);

		/** `input` as a session's: `steer` has it reach a run under way at its next step, else it waits for a run of its own. */
		const fromSlack = (channel: string, input: Input, steer: boolean) => ({
			text: input.text,
			author: { kind: "plugin", plugin: slackPlugin.name, name: authorName(input.author) } as const,
			requestId: `slack:${channel}:${input.id}`,
			steer,
		});

		/** The message bot `bot`'s last batch in `channel` (its thread `thread`) ended with. */
		const cursorOf = async (bot: BotId, channel: string, thread: string, ctx: Ctx<PiRoamPrincipal>) =>
			// Cast: a channel's id as Slack sent it.
			(await self.tx((tx) => tx.get(cursors, { bot, channel: channel as ChannelId, thread }), ctx))?.after;

		/** Mention `mention` of bot `bot` (see the file's head). */
		const onMention = async (bot: BotId, run: Running, mention: SlackMention) => {
			// A link replaced (new tokens, a switch off and on) hears nothing more: its successor does.
			if (links.value.get(bot) !== run || isOwn(mention, run.link.self)) return;
			if (byChannel.get(channelKey(bot, mention.channel))?.on !== true) return;
			const ctx = await live;
			const channel = await run.link.channel(mention.channel);
			if (channel === undefined || channel.shared) return;
			const root = mention.thread_ts === mention.ts ? undefined : mention.thread_ts;
			const place: Place = { channel, root };
			// A command runs at once, never behind a batch under way (a stop must reach the run).
			const command = commandOf(wordsWithout(mention, run.link.self.user), []);
			if (command !== undefined) return runCommand(bot, run, place, mention, command, ctx);
			// One at a time per channel: a second mention starts where the first one's batch ended.
			await run.link.turn(channel.id, async () => {
				// Delivered already (a catch-up, then the same mention again from Slack).
				const at = await cursorOf(bot, channel.id, root ?? CHANNEL_ITSELF, ctx);
				if (at !== undefined && !later(mention.ts, at)) return;
				if (!botTurnAllowed(run, mention)) return;
				const thread = root ?? mention.ts;
				markSeen(run, channel.id, thread, mention.ts);
				try {
					const session = await sessionFor(bot, channel, ctx);
					const input = await batchOf(bot, run, place, mention, at, session, ctx);
					await deliver(bot, run, session, place, input, ctx);
				} catch (error) {
					unmarkSeen(run, channel.id, thread);
					run.failed.add(threadKey(channel.id, mention.ts));
					unawaited(
						"slack: saying a mention failed",
						run.link.rest.post(channel.id, `⚠️ I couldn't take this question: ${messageOf(error)}`, thread),
					);
					throw error;
				}
				await self.tx(async (tx) => {
					// Cast: a channel's id as Slack sent it.
					const id = channel.id as ChannelId;
					tx.put(cursors, { bot, channel: id, thread, after: mention.ts });
					if (root === undefined) tx.put(cursors, { bot, channel: id, thread: CHANNEL_ITSELF, after: mention.ts });
				}, ctx);
			});
		};

		/** `input` of `place` to whom it is for: the channel's session, or the thread's subagent. */
		const deliver = async (
			bot: BotId,
			run: Running,
			session: SessionId,
			{ channel, root }: Place,
			input: Input,
			ctx: Ctx<PiRoamPrincipal>,
		) => {
			const waiting = run.asked.get(channel.id) ?? [];
			if (root !== undefined && !waiting.includes(root))
				return toThread(bot, run, session, channel, root, input, ctx);
			// More on the question under way reaches it at its next step; any other question waits for a run of its own.
			const steer = root !== undefined && waiting[0] === root;
			// Before it is sent: a quick answer finds it.
			if (!steer) run.asked.set(channel.id, [...waiting, root ?? input.id]);
			try {
				await send(session, undefined, fromSlack(channel.id, input, steer), ctx);
			} catch (error) {
				if (!steer) answeredIn(run, channel.id, root ?? input.id);
				throw error;
			}
		};

		/** The first question of thread `thread` waiting in channel `channel` is done. */
		const answeredIn = (run: Running, channel: string, thread: string) => {
			const waiting = [...(run.asked.get(channel) ?? [])];
			const at = waiting.indexOf(thread);
			if (at >= 0) waiting.splice(at, 1);
			if (waiting.length === 0) run.asked.delete(channel);
			else run.asked.set(channel, waiting);
		};

		/** Marks message `ts` with eyes or takes them off, in the order asked: a quick answer's removal never overtakes. */
		const setSeen = (run: Running, channel: string, ts: string, on: boolean) =>
			void run.link
				.turn(`seen:${channel}/${ts}`, () => run.link.rest.seen(channel, ts, on))
				.catch(async (error: unknown) => {
					// Slack's refusals (no scope, no such reaction now) are no news; anything else is.
					if (!(error instanceof SlackError)) reportError("slack: a reaction", error, await live);
				});
		/** Marks mention `ts` of thread `thread` as seen, until `unmarkSeen`. A refusal (no scope) leaves it unmarked. */
		const markSeen = (run: Running, channel: string, thread: string, ts: string) => {
			const key = threadKey(channel, thread);
			run.seen.set(key, [...(run.seen.get(key) ?? []), ts]);
			setSeen(run, channel, ts, true);
		};
		const unmarkSeen = (run: Running, channel: string, thread: string) => {
			const key = threadKey(channel, thread);
			// The question itself too: a connection before this one (or the server before a restart) may have marked it.
			for (const ts of new Set([thread, ...(run.seen.get(key) ?? [])])) setSeen(run, channel, ts, false);
			run.seen.delete(key);
		};

		/**
		 * What bot `bot` missed while it was offline: in each channel switched on, and each thread it was mentioned in
		 * lately, the newest mention after the cursor (no command, none of its own) delivers, as if it had just arrived,
		 * with everything before it in its batch.
		 */
		const catchUp = async (bot: BotId, run: Running) => {
			const ctx = await live;
			const rows = await self.tx(
				(tx) =>
					tx.page(
						cursors,
						query(Cursors).where((row) => eq(row.bot, bot)),
						CHANNELS_MAX,
					),
				ctx,
			);
			const oldest = tsAt(Date.now() - CATCH_UP_AGE_MS);
			const on = rows.items.filter((row) => byChannel.get(channelKey(bot, row.channel))?.on === true);
			const lately = on
				.filter((row) => row.thread !== CHANNEL_ITSELF && later(row.after, oldest))
				.sort((a, b) => (later(a.after, b.after) ? -1 : 1))
				.slice(0, CATCH_UP_THREADS);
			for (const { channel, thread, after } of [...on.filter((row) => row.thread === CHANNEL_ITSELF), ...lately]) {
				if (links.value.get(bot) !== run) return;
				try {
					const { messages } = await read(run, channel, thread === CHANNEL_ITSELF ? undefined : thread, {
						after,
						most: BATCH_MAX,
					});
					const missed = messages.findLast(
						(each) => !isOwn(each, run.link.self) && mentions(each, run.link.self.user) && !isCommand(run, each),
					);
					if (missed === undefined || run.failed.has(threadKey(channel, missed.ts))) continue;
					const { thread_ts: _root, ...own } = missed;
					// A thread's answer shown in the channel too is its thread's, not a question of the channel's own.
					if (thread === CHANNEL_ITSELF && missed.subtype === "thread_broadcast") continue;
					await onMention(bot, run, {
						...own,
						channel,
						...(thread === CHANNEL_ITSELF ? {} : { thread_ts: thread }),
					});
				} catch (error) {
					// A channel or thread gone away skips only itself.
					reportError(`slack: catching up in ${channel} ${thread}`, error, ctx);
				}
			}
		};

		/** The messages in `range` of channel `channel` itself, or of its thread under message `root`. */
		const read = (run: Running, channel: string, root: string | undefined, range: Range): Promise<Messages> =>
			root === undefined ? run.link.rest.history(channel, range) : run.link.rest.replies(channel, root, range);

		/** Whether `message` is a channel command (a mention of the bot whose remaining words are one). */
		const isCommand = (run: Running, message: SlackMessage): boolean =>
			mentions(message, run.link.self.user) &&
			commandOf(wordsWithout(message, run.link.self.user), []) !== undefined;

		/**
		 * Channel command `command` of `mention` in `place`: run on the channel session's main conversation (also in the
		 * thread of a question it still has), or the thread's subagent, its words posted in the thread.
		 */
		const runCommand = async (
			bot: BotId,
			run: Running,
			{ channel, root }: Place,
			mention: SlackMention,
			command: Command,
			ctx: Ctx<PiRoamPrincipal>,
		): Promise<void> => {
			const session = byChannel.get(channelKey(bot, channel.id))?.session;
			const waiting = run.asked.get(channel.id) ?? [];
			const main = root === undefined || waiting.includes(root);
			let text: string;
			try {
				let conversation: ConversationKey | undefined;
				if (!main) {
					// Cast: a channel's id as Slack sent it.
					const key = { bot, channel: channel.id as ChannelId, thread: root };
					const row = await self.tx((tx) => tx.get(threads, key), ctx);
					conversation = row?.session === session ? row?.conversation : undefined;
				}
				if (session === undefined || (!main && conversation === undefined))
					text =
						command === "stop" ? "Nothing is running." : "Nobody answers here yet: mention me with a question.";
				else {
					({ text } = await asServer(
						async (as) =>
							(await as.get(SlackWorker, { session })).command(
								{ ...(conversation === undefined ? {} : { conversation }), command },
								as,
							),
						ctx,
					));
					if (command === "stop") {
						// A stop takes the questions waiting behind the one under way with it.
						for (const thread of main ? waiting : [root]) unmarkSeen(run, channel.id, thread);
						if (main) {
							run.asked.delete(channel.id);
							// The requests for threads' subagents waited there too.
							for (const where of [...run.awaiting.keys()].filter((key) => key.startsWith(`${channel.id}/`))) {
								run.awaiting.delete(where);
								run.pending.delete(where);
								unmarkSeen(run, channel.id, where.slice(channel.id.length + 1));
							}
						}
						if (main && waiting.length > 1)
							text += ` The ${waiting.length - 1} waiting behind it won't be answered either.`;
					}
				}
			} catch (error) {
				text = `Could not reach Pi: ${messageOf(error)}`;
			}
			await run.link.rest.post(channel.id, text, root ?? mention.ts);
		};

		/**
		 * Whether `mention` may start a run: a person's always, which ends the bots' streak there; a bot's while fewer than
		 * `MAX_BOT_TURNS` runs in a row there were started by bots (two bots mentioning each other would talk forever). The
		 * first one refused gets a short notice.
		 */
		const botTurnAllowed = (run: Running, mention: SlackMention): boolean => {
			// In one place per channel: a bot answering in a new thread each time is the same talk.
			const where = mention.channel;
			if (!isBot(mention)) {
				run.botTurns.delete(where);
				return true;
			}
			const streak = run.botTurns.get(where) ?? { turns: 0, noticed: false };
			run.botTurns.set(where, streak);
			if (streak.turns < MAX_BOT_TURNS) {
				streak.turns++;
				return true;
			}
			if (!streak.noticed) {
				streak.noticed = true;
				unawaited(
					"slack: the bots' notice",
					run.link.rest.post(
						where,
						`Not answering more bots here until a person mentions me (${MAX_BOT_TURNS} bot turns in a row).`,
						mention.thread_ts ?? mention.ts,
					),
				);
			}
			return false;
		};

		/**
		 * The input mention `mention` of `place` sends: every message there after the cursor `after` up to the mention (a
		 * thread without one from its start, a channel without one its last `FIRST_BATCH`), oldest first, the bot's own
		 * messages and its commands left out, under a header naming the thread the answer goes to.
		 */
		const batchOf = async (
			bot: BotId,
			run: Running,
			{ channel, root }: Place,
			mention: SlackMention,
			after: string | undefined,
			session: SessionId,
			ctx: Ctx<PiRoamPrincipal>,
		): Promise<Input> => {
			const { link } = run;
			const most = after === undefined && root === undefined ? FIRST_BATCH : BATCH_MAX;
			const range: Range = { after, last: mention.ts, most };
			let { messages, cut } = await read(run, channel.id, root, range);
			const last = messages.at(-1);
			if (last?.ts === mention.ts && previewMissing(last)) {
				await new Promise((resolve) => setTimeout(resolve, PREVIEW_WAIT_MS));
				({ messages, cut } = await read(run, channel.id, root, range));
			}
			// Slack's history may lag behind its events.
			if (messages.at(-1)?.ts !== mention.ts) messages = [...messages, mention];
			const kept = messages.filter(
				(each) => each.ts === mention.ts || (!isOwn(each, link.self) && !isCommand(run, each)),
			);
			await link.learn(peopleOf(kept));
			const nameOf = (id: string) => link.nameOf(id);
			const saved = await attachmentsOf(bot, run, { channel, root }, kept, session, ctx);
			const lines = kept.flatMap((each) => paragraphOf(each, link.self, nameOf, saved) ?? []);
			const since =
				after !== undefined
					? "since you were last mentioned there"
					: root === undefined
						? "the newest ones"
						: "since the thread started";
			const holds =
				`${lines.length} message${lines.length === 1 ? "" : "s"} of the ${root === undefined ? "channel" : "thread"} ` +
				`${since}${cut ? ", earlier ones left out" : ""}; the last one mentions you`;
			return {
				id: mention.ts,
				author: authorOf(mention, nameOf),
				text: [inputHeader(channel.name, root ?? mention.ts, holds), ...lines].join("\n\n"),
			};
		};

		/** Input `input` of the thread under `root` to its subagent of `session`, asking for one first if it has none. */
		const toThread = async (
			bot: BotId,
			run: Running,
			session: SessionId,
			channel: KnownChannel,
			root: string,
			input: Input,
			ctx: Ctx<PiRoamPrincipal>,
		) => {
			// Cast: a channel's id as Slack sent it.
			const key = { bot, channel: channel.id as ChannelId, thread: root };
			const row = await self.tx(async (tx): Promise<{ readonly conversation?: ConversationKey }> => {
				const now = await tx.get(threads, key);
				if (now !== undefined && now.session === session) return now;
				// New, or of a session the channel no longer has: its subagent is asked for anew.
				tx.put(threads, { ...key, session });
				return {};
			}, ctx);
			const where = threadKey(channel.id, root);
			if (row.conversation !== undefined && !run.awaiting.has(where)) {
				await send(session, row.conversation, fromSlack(channel.id, input, true), ctx);
				return;
			}
			run.pending.set(where, [...(run.pending.get(where) ?? []), input]);
			const asked = run.awaiting.get(where);
			if (asked !== undefined && epochNow() - asked < SETUP_RETRY_MS) return;
			run.awaiting.set(where, epochNow());
			await send(
				session,
				undefined,
				{
					text: setupText(channel.name, root),
					author: { kind: "plugin", plugin: slackPlugin.name, name: BRIDGE_NAME },
					requestId: `slack-setup:${channel.id}:${root}:${input.id}`,
					// After what the agent works on now: a run of its own, whose answer stays in Pi.
					steer: false,
				},
				ctx,
			);
		};

		/**
		 * The files of `messages` (the newest `FILES_MAX`, each at most `FILE_BYTES_MAX`) downloaded into the session's
		 * machine, where its thread's subagent (if known) or main conversation works; answers how a message names each: by
		 * its path, or by why it isn't there.
		 */
		const attachmentsOf = async (
			bot: BotId,
			run: Running,
			{ channel, root }: Place,
			messages: readonly SlackMessage[],
			session: SessionId,
			ctx: Ctx<PiRoamPrincipal>,
		): Promise<(file: SlackFile) => string> => {
			const outcomes = new Map<SlackFile, SavedFile>();
			const wanted: SlackFile[] = [];
			for (const file of messages.flatMap(filesOf).reverse()) {
				// A file kept elsewhere is a link anyone may have made: nothing is fetched from it.
				if (file.is_external === true || file.mode === "external")
					outcomes.set(file, { error: "kept outside Slack" });
				else if ((file.url_private_download ?? file.url_private) === undefined)
					outcomes.set(file, { error: "Slack gives no access to it" });
				else if ((file.size ?? 0) > FILE_BYTES_MAX)
					outcomes.set(file, { error: `larger than ${FILE_BYTES_MAX / 1048576} MiB` });
				else if (wanted.length >= FILES_MAX) outcomes.set(file, { error: "too many files at once" });
				else wanted.push(file);
			}
			if (wanted.length > 0) {
				let conversation: ConversationKey | undefined;
				if (root !== undefined) {
					// Cast: a channel's id as Slack sent it.
					const key = { bot, channel: channel.id as ChannelId, thread: root };
					const row = await self.tx((tx) => tx.get(threads, key), ctx);
					conversation = row?.session === session ? row?.conversation : undefined;
				}
				await saveFiles(run, session, conversation, wanted, outcomes, ctx);
			}
			return (file) => {
				const name = fileName(file);
				const { path, error } = outcomes.get(file) ?? { error: "not downloaded" };
				if (path === undefined) return `[attachment: ${name} (not downloaded: ${error})]`;
				const image = /\.(png|jpe?g|gif|webp)$/i.test(name) ? "; an image: read it to see it" : "";
				return `[attachment: ${name}, saved at ${path}${image}]`;
			};
		};

		/**
		 * `files` downloaded by the server and written through the connection of the machine where `conversation` (the main
		 * one when left out) of `session` works, into the session's folder of that machine's uploads folder (the machine
		 * never reaches Slack). Where each went, or why not, goes to `outcomes`.
		 */
		const saveFiles = async (
			run: Running,
			session: SessionId,
			conversation: ConversationKey | undefined,
			files: readonly SlackFile[],
			outcomes: Map<SlackFile, SavedFile>,
			ctx: Ctx<PiRoamPrincipal>,
		): Promise<void> => {
			const none = (error: string) => {
				for (const file of files) outcomes.set(file, { error });
			};
			let host: MachineHost | undefined;
			try {
				const location = await asServer(
					async (root) =>
						(await root.get(SlackWorker, { session })).location(
							conversation === undefined ? {} : { conversation },
							root,
						),
					ctx,
				);
				if (location === null) return none("the session works on no machine");
				host = await asServer(
					async (root) =>
						reachMachine(await root.get(Things, {}), machines.value, session, location.machine, root),
					ctx,
				);
				if (host === undefined) return none(`machine ${location.machine} can't be reached from here`);
			} catch (error) {
				return none(`the session's machine can't be reached: ${messageOf(error)}`);
			}
			const env = host.env;
			const folder = await env.joinPath([host.uploads, session], ctx);
			if (!folder.ok) return none(`the uploads folder: ${folder.error.message}`);
			const made = await env.createDir(folder.value, { recursive: true }, ctx);
			if (!made.ok) return none(`the uploads folder: ${made.error.message}`);
			for (const file of files) {
				try {
					const url = file.url_private_download ?? file.url_private ?? "";
					const bytes = await run.link.rest.download(url, FILE_BYTES_MAX, ctx.abortSignal);
					const path = await env.joinPath(
						[folder.value, `${randomBytes(4).toString("hex")}-${safeName(fileName(file))}`],
						ctx,
					);
					if (!path.ok) throw path.error;
					const written = await env.writeFile(path.value, bytes, ctx);
					if (!written.ok) throw written.error;
					outcomes.set(file, { path: path.value });
				} catch (error) {
					outcomes.set(file, { error: messageOf(error) });
				}
			}
		};

		/** Posts what run end `end` says to channel `channel`, in thread `thread`, after what was posted there before. */
		const post = (run: Running, channel: string, thread: string | undefined, end: RunEnded) =>
			run.link.turn(`post:${channel}`, async () => {
				if (thread !== undefined) unmarkSeen(run, channel, thread);
				const text = textOf(end);
				if (text === undefined) return;
				try {
					// Read anew: it may have been shared with another organization while the agent worked.
					const now = await run.link.channel(channel);
					if (now === undefined || now.shared) throw new Error("the bot can't post in this channel now");
					await run.link.rest.post(channel, text, thread);
				} catch (error) {
					reportError(`slack: posting to channel ${channel}`, error, await live);
				}
			});

		/** Session `session`'s run end `report` (see the file's head). */
		const onEnded = async (session: SessionId, report: RunReport, ctx: Ctx<PiRoamPrincipal>) => {
			const row = bySession.get(session);
			const run = row === undefined ? undefined : links.value.get(row.bot);
			if (row === undefined || run === undefined) return;
			const { bot, channel } = row;
			if (report.main) {
				if (report.thread !== undefined) answeredIn(run, channel, report.thread);
				return void post(run, channel, report.thread, report.end);
			}
			const root = threadOfAgent(report.subagent ?? "");
			if (root === undefined) return;
			const key = { bot, channel, thread: root };
			const kept = await self.tx((tx) => tx.get(threads, key), ctx);
			if (kept === undefined || kept.session !== session) return;
			const where = threadKey(channel, root);
			const asked = run.awaiting.has(where);
			// Another conversation than the one kept is one the main agent started for the thread since.
			if (kept.conversation !== report.conversation)
				await self.tx(async (tx) => tx.update(threads, key, { conversation: report.conversation }), ctx);
			if (!asked && kept.conversation !== undefined) return void post(run, channel, root, report.end);
			// The answer to the bridge's request: it names the subagent's conversation; the queued inputs go there.
			run.awaiting.delete(where);
			const queued = run.pending.get(where) ?? [];
			run.pending.delete(where);
			if (report.end.kind === "failed") void post(run, channel, root, report.end);
			if (queued.length === 0) return;
			// After this call: the worker reporting waits for nothing of it.
			unawaited(
				`slack: thread ${root}'s first messages`,
				run.link.turn(channel, async () => {
					const background = await live;
					for (const input of queued)
						await send(session, report.conversation, fromSlack(channel, input, true), background);
				}),
			);
		};

		/** Starts bot `bot`'s link with `tokens`, kept in Secrets as `secret`. */
		const connect = (bot: BotId, secret: string, tokens: Tokens, ctx: Ctx<PiRoamPrincipal>): Running => {
			const run: Running = {
				link: new Link({
					tokens,
					api: process.env.PI_SLACK_API_URL ?? API_URL,
					files: process.env.PI_SLACK_FILES_URL ?? `https://${FILES_HOST}`,
					// Cast: `ws`'s socket has the listeners the connection uses (`message`'s `data`, `close`'s code, `ping`).
					socket: (url) => new WebSocket(url) as unknown as ModeSocket,
					fetch: globalThis.fetch,
					timers: GLOBAL_TIMERS,
					events: {
						status: (status) => {
							if (links.value.get(bot) !== run) return;
							setStatus(bot, statusOf(status));
							if (status.kind !== "ready") return;
							appIds.set({ ...appIds.value, [bot]: status.app });
							// Slack names whose tokens they are; then what was missed while there was no connection.
							unawaited(
								`slack: bot ${bot}'s catch-up`,
								live.then(async (background) => {
									await self.tx((tx) => adopt(tx, bot, `${status.me.team}:${status.me.user}`), background);
									await catchUp(bot, run);
								}),
							);
						},
						channels: (list) => {
							if (links.value.get(bot) === run) known.set({ ...known.value, [bot]: list });
						},
						mention: (mention) => unawaited("slack: a mention from Slack", onMention(bot, run, mention)),
					},
					report: (what, error) => reportError(what, error, ctx),
				}),
				secret,
				asked: new Map(),
				seen: new Map(),
				awaiting: new Map(),
				pending: new Map(),
				botTurns: new Map(),
				failed: new Set(),
			};
			return run;
		};

		// The bots' links follow their rows: one per bot switched on with its tokens, made anew for new ones.
		self.on(botRows, async ({ value: rows }, ctx) => {
			if (rows.length >= BOTS_MAX) reportWarning(`slack: more than ${BOTS_MAX} bots; the rest are left out`, ctx);
			const running = links.value;
			const wanted = new Map(rows.filter((row) => row.enabled && row.token !== "").map((row) => [row.bot, row]));
			for (const [bot, run] of running) {
				if (wanted.get(bot)?.token === run.secret) continue;
				run.link.stop();
				running.delete(bot);
				setStatus(bot, undefined);
			}
			for (const [bot, row] of wanted) {
				if (running.has(bot)) continue;
				let tokens: Tokens;
				try {
					tokens = await withSecret(
						secrets,
						{ thing: bot, token: row.token },
						// Cast: as `setTokens` wrote it.
						(bytes) => JSON.parse(new TextDecoder().decode(bytes)) as Tokens,
						ctx,
					);
				} catch (error) {
					reportError(`slack: bot ${bot}'s tokens can't be read`, error, ctx);
					setStatus(bot, { kind: "failed", why: "other", detail: "the tokens can't be read from Secrets" });
					continue;
				}
				const run = connect(bot, row.token, tokens, ctx);
				running.set(bot, run);
				setStatus(bot, CONNECTING);
				// A new connection lists what Slack answers it, nothing an earlier one saw.
				const { [bot]: _channels, ...channelsLeft } = known.value;
				known.set(channelsLeft);
				const { [bot]: _app, ...appsLeft } = appIds.value;
				appIds.set(appsLeft);
				run.link.start();
			}
			// A bot gone or switched off shows no channels it saw.
			const kept = Object.fromEntries(Object.entries(known.value).filter(([bot]) => running.has(bot as BotId)));
			if (Object.keys(kept).length !== Object.keys(known.value).length) known.set(kept);
		});

		self.on(channelRows, ({ value: rows }, ctx) => {
			if (rows.length >= CHANNELS_MAX)
				reportWarning(`slack: more than ${CHANNELS_MAX} channel rows; the rest are left out`, ctx);
			byChannel = new Map(rows.map((row) => [channelKey(row.bot, row.channel), row]));
			bySession = new Map(
				rows.flatMap((row) => (row.on && row.session !== undefined ? [[row.session, row] as const] : [])),
			);
		});

		// Secrets of a bot other than its tokens now (a save cancelled half-way) go at the start.
		self.onLive(async (ctx) => {
			const rows = await self.tx((tx) => tx.page(bots, query(Bots), BOTS_MAX), ctx);
			for (const row of rows.items)
				await secrets.keepOnly({ thing: row.bot, tokens: row.token === "" ? [] : [row.token] }, ctx);
		});

		return {
			bots: self.derive([botRows, channelRows, statuses, known, appIds], ([rows, channelList, now, seen, ids]) =>
				viewsOf(rows, channelList, now, seen, ids),
			),
			sessions: self.derive([channelRows, known], ([rows, seen]) => bridgesOf(rows, seen)),
			made: ({ bot, workspace, owner }, ctx) =>
				self.tx(async (tx) => {
					tx.put(bots, { bot, workspace, ...(owner === undefined ? {} : { owner }), token: "", enabled: true });
					return null;
				}, ctx),
			setTokens: async ({ bot, tokens }, ctx) => {
				const value = new TextEncoder().encode(JSON.stringify({ app: tokens.app.trim(), bot: tokens.bot.trim() }));
				let secret: string;
				try {
					secret = await secrets.put({ thing: bot, value }, ctx);
				} finally {
					value.fill(0);
				}
				let before: string;
				try {
					before = await self.tx(async (tx) => {
						const row = await tx.get(bots, { bot });
						if (row === undefined) throw invalid("args", `slack: no bot ${bot}`);
						tx.update(bots, { bot }, { token: secret });
						return row.token;
					}, ctx);
				} catch (error) {
					await secrets.remove({ thing: bot, token: secret }, ctx);
					throw error;
				}
				if (before !== "") await secrets.remove({ thing: bot, token: before }, ctx);
				return null;
			},
			removeTokens: async ({ bot }, ctx) => {
				const before = await self.tx(async (tx) => {
					const row = await tx.get(bots, { bot });
					if (row === undefined || row.token === "") return "";
					tx.update(bots, { bot }, { token: "" });
					return row.token;
				}, ctx);
				if (before !== "") await secrets.remove({ thing: bot, token: before }, ctx);
				return null;
			},
			setEnabled: ({ bot, enabled }, ctx) =>
				self.tx(async (tx) => {
					if ((await tx.get(bots, { bot })) === undefined) throw invalid("args", `slack: no bot ${bot}`);
					tx.update(bots, { bot }, { enabled });
					return null;
				}, ctx),
			switchChannel: async ({ bot, channel, on }, ctx) => {
				if (on && known.value[bot]?.find((each) => each.id === channel)?.shared === true)
					throw invalid("args", "slack: this channel has people of another organization in it");
				return self.tx(async (tx) => {
					if ((await tx.get(bots, { bot })) === undefined) throw invalid("args", `slack: no bot ${bot}`);
					// The bot's channels as stored before this write (a page reads no write of its own transaction).
					const all = await tx.page(
						channels,
						query(Channels).where((each) => eq(each.bot, bot)),
						CHANNELS_MAX,
					);
					const row = all.items.find((each) => each.channel === channel);
					if (row === undefined) tx.put(channels, { bot, channel, on });
					else if (row.on !== on) tx.update(channels, { bot, channel }, { on });
					// Switched on, the channel's first batch starts now: nothing said before reaches the agent.
					if (on && row?.on !== true)
						tx.put(cursors, { bot, channel, thread: CHANNEL_ITSELF, after: tsAt(Date.now()) });
					const others = all.items
						.filter((each) => each.on && each.channel !== channel)
						.map((each) => each.channel);
					return on ? [...others, channel].sort() : others;
				}, ctx);
			},
			clear: ({ bot }, ctx) =>
				self.tx(async (tx) => {
					tx.delete(bots, { bot });
					dropPlaces(tx, bot);
					tx.delete(apps, { bot });
					return null;
				}, ctx),
			ended: async ({ session, report }, ctx) => {
				await onEnded(session, report, ctx);
				return null;
			},
			sendFile: async ({ session, conversation, name, data, text }, ctx) => {
				const row = bySession.get(session);
				if (row === undefined) throw invalid("args", "slack: this session is no Slack channel's");
				const run = links.value.get(row.bot);
				if (run === undefined) throw invalid("args", "slack: the bot is not connected to Slack now");
				const channel = await run.link.channel(row.channel);
				if (channel === undefined || channel.shared)
					throw invalid("args", "slack: the bot can't post in this channel now");
				// A thread's subagent sends to its thread; the main agent to the question it works on, else the channel.
				const rows = await self.tx(
					(tx) =>
						tx.page(
							threads,
							query(Threads).where((each) => eq(each.bot, row.bot)),
							CHANNELS_MAX,
						),
					ctx,
				);
				const own = rows.items.find((each) => each.session === session && each.conversation === conversation);
				const thread = own?.thread ?? run.asked.get(row.channel)?.[0];
				await run.link.rest.postFile(row.channel, name, data, text ?? "", thread);
				return { channel: row.channel };
			},
		};
	});
}

/** Where an attachment went: its path on the session's machine, or why it isn't there. */
type SavedFile = { readonly path?: string; readonly error?: string };

/** `error`'s words, at most 500 characters. */
function messageOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

/** The key of bot `bot`'s channel `channel` in the bridge's memory. */
function channelKey(bot: BotId, channel: string): string {
	return JSON.stringify([bot, channel]);
}

/** The key of the thread under message `root` of channel `channel` in the bridge's memory. */
function threadKey(channel: string, root: string): string {
	return `${channel}/${root}`;
}

/** A link's status as the bot shows it. */
function statusOf(status: LinkStatus): BotStatus {
	switch (status.kind) {
		case "connecting":
			return { kind: "connecting", detail: status.detail.slice(0, 1000) };
		case "ready":
			return { kind: "connected", user: status.me.name.slice(0, 200), team: status.me.teamName.slice(0, 200) };
		case "failed":
			return { kind: "failed", why: status.why, detail: status.detail.slice(0, 1000) };
	}
}

/** What a run's end posts: its answer, why there is none, or nothing (a quiet one). */
function textOf(end: RunEnded): string | undefined {
	switch (end.kind) {
		case "answer":
			return end.text;
		case "quiet":
			return undefined;
		case "failed":
			return `⚠️ No answer (${end.reason}${end.detail === "" ? "" : `: ${end.detail}`})`;
	}
}

/** Every bot's view (see `BotView`): its row, its channel rows, its link's status, the channels it is in, its app. */
function viewsOf(
	rows: readonly { bot: BotId; token: string; enabled: boolean }[],
	channelRows: readonly ChannelRow[],
	statuses: Readonly<Record<string, BotStatus>>,
	known: Readonly<Record<string, readonly KnownChannel[]>>,
	apps: Readonly<Record<string, string>>,
): Record<string, BotView> {
	const views: Record<string, BotView> = {};
	for (const row of rows) {
		const own = new Map(
			channelRows.filter((each) => each.bot === row.bot).map((each) => [each.channel as string, each]),
		);
		const channelsOf: BotChannel[] = (known[row.bot] ?? []).map((each) => {
			const stored = own.get(each.id);
			const on = stored?.on === true && !each.shared;
			return {
				// Cast: a channel's id as Slack sent it.
				channel: each.id as ChannelId,
				name: each.name.slice(0, 200),
				shared: each.shared,
				on,
				session: on ? (stored.session ?? null) : null,
			};
		});
		views[row.bot] = {
			status: !row.enabled ? OFF : row.token === "" ? NO_TOKEN : (statuses[row.bot] ?? CONNECTING),
			token: row.token !== "",
			app: row.token === "" ? "" : (apps[row.bot] ?? "").slice(0, 32),
			enabled: row.enabled,
			channels: channelsOf,
		};
	}
	return views;
}

/** Every bridged session's channel, by the session's id (its name as the bot sees it now, `""` while unseen). */
function bridgesOf(
	rows: readonly ChannelRow[],
	known: Readonly<Record<string, readonly KnownChannel[]>>,
): Record<string, Bridge> {
	const bridges: Record<string, Bridge> = {};
	for (const row of rows) {
		if (!row.on || row.session === undefined) continue;
		bridges[row.session] = { channel: known[row.bot]?.find((each) => each.id === row.channel)?.name ?? "" };
	}
	return bridges;
}

/** What the bridge asks channel `channel`'s main agent to start the subagent of thread `root` with (a prompt). */
function setupText(channel: string, root: string): string {
	const name = threadAgent(root);
	// Forked: it starts from the main conversation as it was before this request (it knows the channel's talk so far,
	// and not this request), with the main agent's model and tools.
	const task =
		`From now on you answer in the Slack thread ${root} of #${channel}, the channel you know, bridged by the Slack ` +
		"plugin: when someone mentions you there, the Slack plugin sends you what was written in the thread since you were " +
		"last mentioned, and your final answer is posted to the thread. Answer this message with the one word: ready";
	return (
		`Someone mentions you again in the Slack thread ${root} of #${channel}. It gets a subagent of its own, forked from ` +
		"this conversation, which the Slack plugin talks to directly. Run exactly this script now, then end your turn with " +
		"the one word: ok\n\n" +
		"```js\n" +
		`const name = ${JSON.stringify(name)};\n` +
		`const task = ${JSON.stringify(task)};\n` +
		"try {\n" +
		'\treturn await tools.pi__subagents__tools__spawn({ name, task, context: "fork", wait: true });\n' +
		"} catch {\n" +
		'\treturn await tools.pi__subagents__tools__send({ to: name, message: "Answer with the one word: ready", wait: true });\n' +
		"}\n" +
		"```"
	);
}

/** Resolves once `ctx` is aborted (the attempt ended). */
function untilAborted(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const signal = ctx.abortSignal;
	if (signal === undefined) return new Promise(() => {});
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}
