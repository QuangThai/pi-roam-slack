// The Slack plugin's texts people read: its ticks' labels, its kind's title, the bot's Settings part (the next step's
// card, the channels, the bot's own rows) and its status line.

import { slackPlugin } from "./plugin.ts";

export const messages = slackPlugin.messages({
	en: {
		kindTitle: "Slack bot",
		tickRead: "Read",
		tickEdit: "Edit",
		// The status line.
		statusOff: "Switched off",
		statusNoToken: "Not set up yet",
		statusConnecting: "Connecting to Slack…",
		statusConnected: (user: string, team: string) => `Connected to ${team} as ${user}`,
		statusChannels: (count: number) => (count === 1 ? "in 1 channel" : `in ${count} channels`),
		statusNoChannel: "in no channel yet",
		statusAppToken: "Slack refused the app-level token.",
		statusBotToken: "Slack refused the bot token.",
		statusScopes: "The Slack app is missing a permission.",
		statusFix: "Open the app in Slack",
		statusOther: (detail: string) => `Can't connect to Slack (${detail})`,
		// The next step: no tokens yet.
		setupTitle: "Set up your Slack bot",
		setupIntro:
			"The bot is a Slack app of your own. Make a new one for Pi: Slack splits the messages of an app two programs share.",
		setupStep1: "Create the app from the link: pick your workspace and confirm. Its permissions are filled in.",
		createApp: "Create the Slack app",
		setupStep2:
			"In the app, open Install App, install it to the workspace, and copy the Bot User OAuth Token (it starts with xoxb-).",
		setupStep3:
			"Open Basic Information, and under App-Level Tokens generate one with the scope connections:write (it starts with xapp-).",
		setupStep4: "Paste both tokens here and save them:",
		botTokenPlaceholder: "Bot token (xoxb-…)",
		appTokenPlaceholder: "App-level token (xapp-…)",
		saveTokens: "Save tokens",
		openApp: "Open the app in Slack",
		// The next step: Slack refused something.
		appTokenTitle: "Slack refused the app-level token",
		appTokenBody:
			"On the app's page in Slack, open Basic Information and generate a new app-level token with the scope connections:write. Then paste both tokens here.",
		botTokenTitle: "Slack refused the bot token",
		botTokenBody:
			"On the app's page in Slack, open Install App, install it again and copy the Bot User OAuth Token. Then paste both tokens here.",
		scopesTitle: "The Slack app is missing a permission",
		scopesBody: (detail: string) =>
			`Slack said: ${detail}. Add the permission on the app's page, install the app again, and switch the bot off and on here.`,
		// The next step: connecting, switched off, another failure.
		connectingTitle: "Connecting to Slack…",
		connectingBody: "This takes a few seconds.",
		offTitle: "The bot is switched off",
		offBody: "Switched off, it answers nobody.",
		switchOn: "Switch it on",
		otherTitle: "Can't connect to Slack",
		otherBody: (detail: string) => `What happened: ${detail}`,
		tryAgain: "Try again",
		// The next step: connected, in no channel yet.
		inviteTitle: "The bot is connected: now add it to a channel",
		inviteBody: (user: string) =>
			`In the Slack channel, write /invite @${user}. The channel shows up here by itself within a few seconds.`,
		// The next step: channels to switch on.
		channelsTitle: "Switch on the channels the bot should answer in",
		channelsBody:
			"The bot answers when someone mentions it in a channel you switch on. Everyone in that channel can then have its agent work with what this place gives it, its machine and folder included.",
		readyTitle: "All set",
		readyBody: (channels: string) =>
			`Mention the bot in ${channels} to try it. Once it answered, the channel's row below opens its session.`,
		channelShared: "Shared with another organization: the bot doesn't answer here",
		// The bot's own rows.
		bot: "Bot",
		tokens: "Tokens",
		tokensSaved: "Saved",
		replaceBotToken: "New bot token",
		replaceAppToken: "New app-level token",
		removeTokens: "Remove tokens",
		enabled: "Connected to Slack",
		enabledHint: "Off: the bot answers nobody.",
		channels: "Channels",
	},
});
