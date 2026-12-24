// The Slack bot kind (`piroam.slack.bot`): one Slack app's bot, bridged into the sessions of the workspace it was made
// in. Its two tokens live in Pi's Secrets (only whether it has them is state, and its app's id once known, for the link
// to its settings: `""` while not); Edit (people only, Admin) sets and removes them, switches the bot on and off, and
// picks the channels it answers in among those it is in. Read shows how the connection stands and the channels with
// their sessions. Data only: every facet imports it.

import {
	admin,
	arr,
	bool,
	type IdOf,
	lit,
	method,
	nul,
	obj,
	SessionId,
	type Static,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { ChannelId } from "./channel-id.ts";
import { messages } from "./messages.ts";
import { slackPlugin } from "./plugin.ts";

export { ChannelId } from "./channel-id.ts";

/**
 * How a bot's connection to Slack stands: switched off, no tokens yet, connecting (also between retries), connected as
 * its Slack user in workspace `team`, or refused (tried again now and then: `app-token`, `bot-token`: that token;
 * `scopes`: a permission is missing; `other`: anything else; `detail` Slack's words).
 */
export const BotStatus = union([
	obj({ kind: lit("off") }),
	obj({ kind: lit("no-token") }),
	obj({ kind: lit("connecting"), detail: str({ max: 1000 }) }),
	obj({ kind: lit("connected"), user: str({ max: 200 }), team: str({ max: 200 }) }),
	obj({
		kind: lit("failed"),
		why: union([lit("app-token"), lit("bot-token"), lit("scopes"), lit("other")]),
		detail: str({ max: 1000 }),
	}),
]);

/** How a bot's connection stands (see `BotStatus`). */
export type BotStatus = Static<typeof BotStatus>;

/**
 * A channel the bot is in, whether it answers there, and its session once it has one. A `shared` one has people of
 * another organization in it (Slack Connect): the bot never answers there.
 */
export const BotChannel = obj({
	channel: ChannelId,
	name: str({ max: 200 }),
	shared: bool(),
	on: bool(),
	session: union([SessionId, nul()]),
});

/** A channel of a bot (see `BotChannel`). */
export type BotChannel = Static<typeof BotChannel>;

/** The longest token taken. */
export const TOKEN_MAX = 500;

/** A Slack app's two tokens: its app-level one (`xapp-…`) and its bot's (`xoxb-…`). */
export const BotTokens = obj({
	app: str({ min: 1, max: TOKEN_MAX, pattern: "^xapp-" }),
	bot: str({ min: 1, max: TOKEN_MAX, pattern: "^xoxb-" }),
});

/** A Slack bot (see the file's head). */
export const BotKind = slackPlugin.thing("bot", {
	version: 1,
	// A bot connects to Slack with a credential and starts sessions for its maker: an Admin of the place, a person.
	make: { atLeast: admin, for: "people" },
	state: {
		status: BotStatus,
		token: bool(),
		app: str({ max: 32 }),
		enabled: bool(),
		channels: arr(BotChannel),
	},
	methods: {
		/** Keeps the app's two tokens in Secrets (replacing those before) and connects with them. */
		setTokens: method(BotTokens),
		/** Removes the tokens: the bot disconnects. Safe to repeat. */
		removeTokens: method(obj({})),
		/** Switches the bot on or off: off, it disconnects and answers nobody. */
		setEnabled: method(obj({ enabled: bool() })),
		/** Switches answering in channel `channel` on or off; answers the channels on now. */
		switchChannel: method(obj({ channel: ChannelId, on: bool() }), arr(ChannelId)),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["status", "token", "app", "enabled", "channels"],
			atLeast: viewer,
		},
		edit: {
			label: messages.message("tickEdit"),
			for: "people",
			gives: ["read", "setTokens", "removeTokens", "setEnabled", "switchChannel"],
			atLeast: admin,
		},
	},
});

/** A Slack bot's id. */
export type BotId = IdOf<typeof BotKind>;

/** A Slack bot's id as a schema. */
export const BotId = str<BotId>();
