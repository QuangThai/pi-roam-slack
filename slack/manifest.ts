// The Slack app the bot needs, as a manifest, and the links to make it and to its settings. Plain code: the page uses
// it. The app hears only its mentions (no `message.*` event); it reads a channel's messages when it is mentioned there.

/** The list of a person's Slack apps. */
export const APPS_URL = "https://api.slack.com/apps";

/** The bot's scopes: hear mentions, read the channels it is in and their files and people, post, react, send files. */
export const SCOPES = [
	"app_mentions:read",
	"channels:history",
	"channels:read",
	"chat:write",
	"files:read",
	"files:write",
	"groups:history",
	"groups:read",
	"reactions:write",
	"users:read",
] as const;

/** What the bot is told by Slack: its mentions, and changes to the channels it is in. */
const EVENTS = [
	"app_mention",
	"channel_archive",
	"channel_left",
	"channel_rename",
	"group_archive",
	"group_left",
	"group_rename",
	"member_joined_channel",
] as const;

/** The app's manifest, the bot named `name`. */
export function manifest(name = "Pi"): object {
	return {
		display_information: { name },
		features: { bot_user: { display_name: name, always_online: false } },
		oauth_config: { scopes: { bot: SCOPES } },
		settings: {
			event_subscriptions: { bot_events: EVENTS },
			org_deploy_enabled: false,
			socket_mode_enabled: true,
			token_rotation_enabled: false,
		},
	};
}

/** The link that makes the app from its manifest. */
export function newAppUrl(): string {
	return `${APPS_URL}?${new URLSearchParams({ new_app: "1", manifest_json: JSON.stringify(manifest()) })}`;
}

/** The settings of app `app`; the list of apps when unknown. */
export function appUrl(app: string): string {
	return /^A[A-Z0-9]+$/.test(app) ? `${APPS_URL}/${app}` : APPS_URL;
}
