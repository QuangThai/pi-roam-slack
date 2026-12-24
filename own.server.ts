// The Slack plugin's server objects its own server files share: the bridge, which keeps the bots' rows, connects
// them to Slack and moves messages between Slack and the sessions (`bridge.ts`).

import {
	arr,
	bool,
	bytes,
	map,
	method,
	obj,
	opt,
	PersonId,
	SessionId,
	type Static,
	str,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { BotChannel, BotId, BotStatus, BotTokens, ChannelId } from "./contract.ts";
import { Bridge, RunReport } from "./own.ts";
import { slackPlugin } from "./plugin.ts";

/** One bot as its kind shows it (see `BotKind`'s state). */
export const BotView = obj({
	status: BotStatus,
	token: bool(),
	app: str({ max: 32 }),
	enabled: bool(),
	channels: arr(BotChannel),
});

/** One bot as its kind shows it (see `BotView`). */
export type BotView = Static<typeof BotView>;

/**
 * The bridge, one per Pi: every bot's view by its id (`bots`), every bridged session's channel by the session's id
 * (`sessions`), the bots' writes (each its kind's method, the bot named), a bot's start and removal (its kind's
 * `making` and `deleted`), and the runs' ends its sessions' workers report (`SlackRelay`). It checks no caller: the
 * things layer admits the kind's callers, the relay its workers.
 */
export const SlackBridge = slackPlugin.local("bridge", {
	version: 1,
	params: {},
	members: {
		bots: map(BotView),
		sessions: map(Bridge),
		made: method(obj({ bot: BotId, workspace: WorkspaceId, owner: opt(PersonId) })),
		setTokens: method(obj({ bot: BotId, tokens: BotTokens })),
		removeTokens: method(obj({ bot: BotId })),
		setEnabled: method(obj({ bot: BotId, enabled: bool() })),
		switchChannel: method(obj({ bot: BotId, channel: ChannelId, on: bool() }), arr(ChannelId)),
		clear: method(obj({ bot: BotId })),
		ended: method(obj({ session: SessionId, report: RunReport })),
		sendFile: method(
			obj({ session: SessionId, conversation: ConversationKey, name: str(), data: bytes(), text: opt(str()) }),
			obj({ channel: str() }),
		),
	},
});
