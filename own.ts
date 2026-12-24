// What the Slack plugin's own facets share and nobody else uses: the relay a session's worker reports its runs'
// ends to, the names its inputs are sent under, and how a thread's subagent is named.

import {
	bytes,
	lit,
	method,
	nul,
	obj,
	oneOf,
	opt,
	Server,
	Session,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import { slackPlugin } from "./plugin.ts";
import { isTs } from "./slack/times.ts";

/** The largest file the bridge moves either way: an attachment downloaded into a session, a file an agent sends. */
export const FILE_BYTES_MAX = 25 * 1024 * 1024;

/** What a session bridged to a channel knows of it: the channel's name (`""` while unknown). */
export const Bridge = obj({ channel: str({ max: 200 }) });

/** What a bridged session knows of its channel (see `Bridge`). */
export type Bridge = Static<typeof Bridge>;

/**
 * How a run of a bridged session's conversation ended, as its worker reports it: its final answer's words, nothing to
 * post (`quiet`: an empty answer or exactly `NO_REPLY`; its "typing…" stops), or why it failed (Durable's `runFailure`
 * reason and detail).
 */
export const RunEnded = union([
	obj({ kind: lit("answer"), text: str() }),
	obj({ kind: lit("quiet") }),
	obj({ kind: lit("failed"), reason: str({ max: 100 }), detail: str({ max: 2000 }) }),
]);

/** How a run ended (see `RunEnded`). */
export type RunEnded = Static<typeof RunEnded>;

/**
 * What a worker reports of one run's end: the conversation, whether it is main, its subagent's name, the thread the
 * run's last question asks in (`threadOfInput`; left out: it answers no question of Slack), the end.
 */
export const RunReport = obj({
	conversation: ConversationKey,
	main: union([lit(true), lit(false)]),
	subagent: opt(str({ max: 200 })),
	thread: opt(str({ max: 32 })),
	end: RunEnded,
});

/** One run's end as reported (see `RunReport`). */
export type RunReport = Static<typeof RunReport>;

/**
 * Session `session`'s bridge to Slack, for that session's own worker alone: `bridge`, the channel it is bridged to
 * (`null`: none, the session is no channel's), and `ended`, where the worker reports each run's end of its main
 * conversation and of its threads' subagents (the server posts the answers to Slack).
 */
export const SlackRelay = slackPlugin.remote("relay", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { bridge: union([Bridge, nul()]) },
	methods: {
		ended: method(RunReport),
		/**
		 * Posts file `name` (`data`) with `text` to where `conversation` answers (the question's thread); answers the
		 * channel, refused when the session is no channel's.
		 */
		sendFile: method(
			obj({
				conversation: ConversationKey,
				name: str({ min: 1, max: 300 }),
				data: bytes({ max: FILE_BYTES_MAX }),
				text: opt(str({ max: 2000 })),
			}),
			obj({ channel: str() }),
		),
	},
});

/**
 * The name the bridge's own requests to a session's main agent are sent under (starting a thread's subagent): a run
 * answering only these is never posted to Slack.
 */
export const BRIDGE_NAME = "Slack bridge";

/** The name a Slack user's message is sent under: their name there, marked as Slack's. */
export function authorName(user: string): string {
	return `${user} (Slack)`;
}

/** What the subagents of threads are named: this, then the thread's timestamp, its dot a dash. */
const THREAD_AGENT = "slack-";

/** The name of the subagent of the thread under message `root`. */
export function threadAgent(root: string): string {
	return `${THREAD_AGENT}${root.replace(".", "-")}`;
}

/** The thread (its first message's timestamp) whose subagent is named `name`; `undefined` for any other subagent. */
export function threadOfAgent(name: string): string | undefined {
	if (!name.startsWith(THREAD_AGENT)) return undefined;
	const root = name.slice(THREAD_AGENT.length).replace("-", ".");
	return isTs(root) ? root : undefined;
}

/**
 * The first line of an input of the bridge: channel `channel`, the thread under message `root` the answer goes to, and
 * what the input holds. The worker reads the thread back from it (`threadOfInput`), so each answer is posted under the
 * question it answers, however many wait in the channel's session.
 */
export function inputHeader(channel: string, root: string, holds: string): string {
	return `[Slack #${channel.replace(/[\],\n]/g, " ")}, thread ${root}: ${holds}]`;
}

/** The thread an input of the bridge asks in, from its first line (`inputHeader`); `undefined` for any other text. */
export function threadOfInput(text: string): string | undefined {
	return /^\[Slack #[^\],\n]*, thread ([0-9]+\.[0-9]+): /.exec(text)?.[1];
}

/** The channel commands: a mention of the bot whose remaining text is exactly one (any case, an optional leading `/`). */
export const COMMANDS = ["stop", "status", "compact"] as const;

/** A channel command (see `COMMANDS`). */
export type Command = (typeof COMMANDS)[number];

/** The most attachments one batch downloads. */
export const FILES_MAX = 20;

/**
 * What the server asks of session `session`'s worker for its Slack channel, the server alone: `command` runs a
 * channel command on `conversation` (the main one when left out) and answers its reply's words; `location` answers
 * where `conversation` works (its own location, else its owner's, else the session's; `null`: nowhere), so the server
 * writes a batch's attachments there through the machine's connection.
 */
export const SlackWorker = slackPlugin.remote("worker", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		command: method(obj({ conversation: opt(ConversationKey), command: oneOf(...COMMANDS) }), obj({ text: str() })),
		location: method(obj({ conversation: opt(ConversationKey) }), union([Location, nul()])),
	},
});

/** The command `content` (a message mentioning the bot) is, if it is one: with `mentions` taken out, exactly one. */
export function commandOf(content: string, mentions: readonly string[]): Command | undefined {
	let rest = content;
	for (const mention of mentions) rest = rest.replaceAll(mention, "");
	const word = rest.trim().toLowerCase().replace(/^\//, "");
	return COMMANDS.find((command) => command === word);
}
