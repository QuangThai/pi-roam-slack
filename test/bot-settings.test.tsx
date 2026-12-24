// The bot's Settings part on page stand-ins, as a first-time user walks it: one next-step card by the bot's state (set
// up: the link that makes the app and both tokens' fields; a refused token or a missing permission: the app's page;
// in no channel: how to invite it; channels to switch on; all set; switched off), the channels with their switches and
// sessions' links, the bot's own rows once set up; a reader sees no card and turns nothing; the status line says how it
// stands. Run with `npm run test:page`.

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { type PageStandIns, pageStandIns, standIn, standInValue } from "@earendil-works/pi-roam/v1/testing/page";
import { useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { BotSettings, BotStatusLine, SETTINGS_READ, STATUS_READ } from "../bot-settings.tsx";
import { type BotChannel, BotKind, type BotStatus, type ChannelId } from "../contract.ts";
import { SCOPES } from "../slack/manifest.ts";

const pi = ids.workspace("pi");
const bot = ids.thing("b1", BotKind);
const session = ids.session("s1");
const APP = "A0123456789";
const APP_PAGE = `https://api.slack.com/apps/${APP}`;
const TOKENS = { app: "xapp-test-app", bot: "xoxb-test-bot" };

/** #general on with its session, #random off, #client shared with another organization. */
const CHANNELS: BotChannel[] = [
	{ channel: "C100" as ChannelId, name: "general", shared: false, on: true, session },
	{ channel: "C102" as ChannelId, name: "random", shared: false, on: false, session: null },
	{ channel: "C103" as ChannelId, name: "client", shared: true, on: false, session: null },
];

/** The bot as the stand-in serves it. */
type Bot = {
	readonly token: boolean;
	readonly app: string;
	readonly status: BotStatus;
	readonly enabled: boolean;
	readonly channels: readonly BotChannel[];
};

/** A bot not set up yet. */
const NEW: Bot = { token: false, app: "", status: { kind: "no-token" }, enabled: true, channels: [] };

/** A connected bot, #general on. */
const RUNNING: Bot = {
	token: true,
	app: APP,
	status: { kind: "connected", user: "pi", team: "Test team" },
	enabled: true,
	channels: CHANNELS,
};

let page: PageStandIns | undefined;
afterEach(() => page?.close(context));

/** The page with `state`'s bot in Pi, its reader holding `ticks`; every method taken and logged. */
async function opened(ticks: string[], state: Bot): Promise<PageStandIns> {
	const token = standInValue<boolean>(state.token);
	const status = standInValue(state.status);
	const app = standInValue(state.app);
	const enabled = standInValue(state.enabled);
	const channels = standInValue([...state.channels]);
	page = await pageStandIns(
		{
			builtIns: ["things", "transcript", "mentions", "preferences"],
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Pi",
				things: [{ thing: bot, kind: BotKind.name, name: "Pi Bot", ticks }],
			},
			serve: [
				standIn(BotKind, ({ self }) => ({
					status: () => status.watch(self),
					token: () => token.watch(self),
					app: () => app.watch(self),
					enabled: () => enabled.watch(self),
					channels: () => channels.watch(self),
					setTokens: async () => {
						status.set({ kind: "connecting", detail: "" });
						token.set(true);
						return null;
					},
					removeTokens: async () => null,
					setEnabled: async () => null,
					switchChannel: async () => ["C100" as ChannelId, "C102" as ChannelId],
				})),
			],
		},
		context,
	);
	page.render(<Settings />);
	return page;
}

/** The Settings part and the status line, held as their host holds them. */
function Settings() {
	const hold = useThing(BotKind, pi, bot, [...SETTINGS_READ, ...STATUS_READ]);
	if (hold.kind !== "ready") return null;
	const props = { readOnly: false, kept: null, route: NO_ROUTE, thing: bot, workspace: pi } as const;
	return (
		<>
			<BotStatusLine held={hold.held} {...props} />
			<BotSettings held={hold.held} {...props} />
		</>
	);
}

/** A part's route: none. */
const NO_ROUTE = { value: undefined, inner: [], go: () => {}, replace: () => {} };

/** The calls the page made of `method`, by their arguments. */
const calls = (on: PageStandIns, method: string) =>
	on.log.calls.filter((call) => call.method === method).map((call) => call.args);

/** An element by selector, once drawn. */
async function drawn<E extends Element>(selector: string): Promise<E> {
	return waitFor(() => {
		const found = document.querySelector<E>(selector);
		assert.ok(found, selector);
		return found;
	});
}

/** The next step's card shown now, by its step. */
const step = () => document.querySelector<HTMLElement>("[data-slack-step]")?.dataset.slackStep;

const statusLine = () => document.querySelector("[data-slack-status]")?.textContent ?? "";

it("sets a new bot up: the link that makes the app with its permissions, both tokens, then gone from the page", async () => {
	const on = await opened(["read", "edit"], NEW);
	await drawn('[data-slack-step="setup"]');
	const create = await drawn<HTMLAnchorElement>('[data-slack-action="create"]');
	assert.equal(create.target, "_blank");
	const made = JSON.parse(new URL(create.href).searchParams.get("manifest_json") ?? "{}");
	assert.deepEqual(made.oauth_config.scopes.bot, [...SCOPES]);
	assert.equal(made.settings.socket_mode_enabled, true);
	// No switch or rows of a bot that isn't set up.
	assert.equal(document.querySelector("[data-slack-enabled]"), null);
	const botField = await drawn<HTMLInputElement>('[data-slack-field="bot"]');
	const appField = await drawn<HTMLInputElement>('[data-slack-field="app"]');
	const save = await drawn<HTMLButtonElement>("[data-slack-save]");
	assert.deepEqual([botField.type, appField.type], ["password", "password"]);
	// The wrong way round, there is nothing to save.
	await on.user.type(botField, TOKENS.app);
	await on.user.type(appField, TOKENS.bot);
	await on.user.click(save);
	assert.deepEqual(calls(on, "setTokens"), []);
	await on.user.clear(botField);
	await on.user.clear(appField);
	await on.user.type(botField, TOKENS.bot);
	await on.user.type(appField, TOKENS.app);
	await on.user.click(save);
	await waitFor(() => assert.deepEqual(calls(on, "setTokens"), [TOKENS]));
	await waitFor(() => assert.equal(step(), "connecting"));
	assert.equal(document.body.innerHTML.includes("test-bot"), false);
	assert.deepEqual(on.errors, []);
});

it("asks for new tokens with the app's page when Slack refused one", async () => {
	await opened(["read", "edit"], {
		...RUNNING,
		status: { kind: "failed", why: "app-token", detail: "invalid_auth" },
	});
	await drawn('[data-slack-step="app-token"]');
	assert.equal((await drawn<HTMLAnchorElement>('[data-slack-action="app"]')).href, APP_PAGE);
	assert.ok(document.querySelector('[data-slack-field="app"]'));
	assert.equal((await drawn<HTMLAnchorElement>("[data-slack-fix]")).href, APP_PAGE);
});

it("names the missing permission and links the app's page", async () => {
	await opened(["read", "edit"], {
		...RUNNING,
		status: { kind: "failed", why: "scopes", detail: "missing_scope: files:read" },
	});
	await drawn('[data-slack-step="scopes"]');
	assert.match(document.body.textContent ?? "", /files:read/);
});

it("says how to add a connected bot to its first channel", async () => {
	await opened(["read", "edit"], { ...RUNNING, channels: [] });
	await drawn('[data-slack-step="invite"]');
	assert.match(document.body.textContent ?? "", /\/invite @pi/);
	assert.match(statusLine(), /Connected to Test team as pi · in no channel yet/);
});

it("asks to switch channels on, and offers no switch for one shared with another organization", async () => {
	const on = await opened(["read", "edit"], {
		...RUNNING,
		channels: CHANNELS.map((channel) => ({ ...channel, on: false, session: null })),
	});
	await drawn('[data-slack-step="channels"]');
	await on.user.click(await drawn<HTMLElement>('[data-slack-channel="C103"]'));
	await on.user.click(await drawn<HTMLElement>('[data-slack-channel="C102"]'));
	await waitFor(() => assert.deepEqual(calls(on, "switchChannel"), [{ channel: "C102", on: true }]));
	assert.match(document.body.textContent ?? "", /Shared with another organization/);
	assert.match(statusLine(), /in 3 channels/);
});

it("says all is set once a channel is on, and links its session", async () => {
	await opened(["read", "edit"], RUNNING);
	const ready = await drawn<HTMLElement>('[data-slack-step="ready"]');
	assert.match(ready.textContent ?? "", /#general/);
	const links = [...document.querySelectorAll("a[href]")].map((link) => link.getAttribute("href") ?? "");
	assert.equal(links.filter((href) => href.includes(session)).length, 1, "a link to #general's session");
});

it("switches a switched-off bot on with a button", async () => {
	const on = await opened(["read", "edit"], { ...RUNNING, enabled: false, status: { kind: "off" } });
	await on.user.click(await drawn<HTMLElement>('[data-slack-action="switch-on"]'));
	await waitFor(() => assert.deepEqual(calls(on, "setEnabled"), [{ enabled: true }]));
});

it("shows a reader no card and no field, and no switch that turns", async () => {
	const on = await opened(["read"], RUNNING);
	const random = await drawn<HTMLElement>('[data-slack-channel="C102"]');
	assert.equal(step(), undefined);
	assert.equal(document.querySelector("[data-slack-field], [data-slack-replace], [data-slack-remove]"), null);
	await on.user.click(random);
	assert.deepEqual(calls(on, "switchChannel"), []);
});
