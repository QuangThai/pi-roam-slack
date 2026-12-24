// A Slack bot's Settings part and status line, one guided flow for someone who never made a Slack app. On top, the next
// step as a card driven by the bot's state, its action a button or a link (a new tab): set the bot up (the link that
// makes the app, its two tokens and their fields), a refused token or a missing permission, add the bot to a channel,
// switch on channels. Below, the channels it is in (each with its switch and its session's link) and the bot's own rows
// (its tokens, its switch). Edit draws the cards, fields and switches; a reader sees the rows read only. Tokens typed go
// to the server once, on Save, and are never shown again.

import { Button, ButtonLink, Card, Heading, Input, Link, List, Stack, Text } from "@earendil-works/elanor-react";
import {
	ActionRow,
	ErrorLine,
	InputRow,
	RowHeading,
	RowList,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useLinks,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useState } from "react";
import type { BotChannel, BotKind, BotStatus } from "./contract.ts";
import { messages } from "./messages.ts";
import { appUrl, newAppUrl } from "./slack/manifest.ts";

/** What the Settings part reads (its registration's `read`, `web.tsx`). */
export const SETTINGS_READ = ["status", "token", "app", "enabled", "channels"] as const;

/** What the status line reads. */
export const STATUS_READ = ["status", "app", "channels"] as const;

/** The plugin's translator, as `useMessages` gives it. */
type T = ReturnType<typeof useBotMessages>["t"];

/** `useMessages` for this plugin's catalog (named for its type). */
function useBotMessages() {
	return useMessages(messages);
}

/** The bot's Settings part (see the file's head). */
export function BotSettings({ held, readOnly }: ThingSettingsProps<typeof BotKind, typeof SETTINGS_READ>) {
	const { status, token, app, enabled, channels } = held.data;
	const edit = readOnly ? undefined : held.can.edit;
	const action = useAction(held);
	const links = useLinks();
	const { t } = useBotMessages();
	const [botToken, setBotToken] = useState("");
	const [appToken, setAppToken] = useState("");
	// Each field takes only its own kind of token: pasting them the wrong way round is the usual slip.
	const savable = botToken.trim().startsWith("xoxb-") && appToken.trim().startsWith("xapp-") && !action.pending;
	const save = () => {
		if (edit === undefined || !savable) return;
		void action.run(async (ctx) => {
			await edit.setTokens({ bot: botToken.trim(), app: appToken.trim() }, ctx);
			setBotToken("");
			setAppToken("");
		});
	};
	const field = (name: string, label: string, value: string, onChange: (value: string) => void) => (
		<Input
			aria-label={label}
			autoComplete="off"
			data-slack-field={name}
			onChange={(event) => onChange(event.currentTarget.value)}
			onKeyDown={(event) => {
				if (event.key === "Enter") save();
			}}
			placeholder={label}
			style={{ minWidth: "22em" }}
			type="password"
			value={value}
		/>
	);
	/** The tokens' fields and Save, in a card. */
	const tokenForm = (
		<Stack align="start" gap="xSmall">
			{field("bot", t("botTokenPlaceholder"), botToken, setBotToken)}
			{field("app", t("appTokenPlaceholder"), appToken, setAppToken)}
			<Button data-slack-save="" disabled={!savable} hierarchy="primary" onClick={save} pending={action.pending}>
				{t("saveTokens")}
			</Button>
		</Stack>
	);
	const next = edit === undefined ? undefined : nextStep();
	function nextStep(): { readonly step: string; readonly title: string; readonly body: ReactNode } | undefined {
		if (edit === undefined) return undefined;
		const card = (step: string, title: string, body: ReactNode) => ({ step, title, body });
		if (!token)
			return card(
				"setup",
				t("setupTitle"),
				<>
					<Text>{t("setupIntro")}</Text>
					<List.Root render={<ol />}>
						<List.Item>
							<Stack align="start" gap="xSmall">
								<Text>{t("setupStep1")}</Text>
								<Out data="create" href={newAppUrl()} primary>
									{t("createApp")}
								</Out>
							</Stack>
						</List.Item>
						<List.Item>
							<Text>{t("setupStep2")}</Text>
						</List.Item>
						<List.Item>
							<Text>{t("setupStep3")}</Text>
						</List.Item>
						<List.Item>
							<Stack gap="xSmall">
								<Text>{t("setupStep4")}</Text>
								{tokenForm}
							</Stack>
						</List.Item>
					</List.Root>
				</>,
			);
		if (!enabled)
			return card(
				"off",
				t("offTitle"),
				<>
					<Text>{t("offBody")}</Text>
					<Button
						data-slack-action="switch-on"
						hierarchy="primary"
						onClick={() => void action.run((ctx) => edit.setEnabled({ enabled: true }, ctx))}
					>
						{t("switchOn")}
					</Button>
				</>,
			);
		const open = (
			<Out data="app" href={appUrl(app)}>
				{t("openApp")}
			</Out>
		);
		if (status.kind === "failed")
			switch (status.why) {
				case "app-token":
				case "bot-token": {
					const own = status.why === "app-token";
					return card(
						status.why,
						t(own ? "appTokenTitle" : "botTokenTitle"),
						<>
							<Text>{t(own ? "appTokenBody" : "botTokenBody")}</Text>
							{open}
							{tokenForm}
						</>,
					);
				}
				case "scopes":
					return card(
						"scopes",
						t("scopesTitle"),
						<>
							<Text>{t("scopesBody", status.detail)}</Text>
							{open}
						</>,
					);
				case "other":
					return card(
						"other",
						t("otherTitle"),
						<>
							<Text>{t("otherBody", status.detail)}</Text>
							<Button
								data-slack-action="try-again"
								onClick={() =>
									void action.run(async (ctx) => {
										// Off and on: the bridge connects anew.
										await edit.setEnabled({ enabled: false }, ctx);
										await edit.setEnabled({ enabled: true }, ctx);
									})
								}
							>
								{t("tryAgain")}
							</Button>
						</>,
					);
			}
		if (status.kind !== "connected")
			return card("connecting", t("connectingTitle"), <Text>{t("connectingBody")}</Text>);
		if (channels.length === 0) return card("invite", t("inviteTitle"), <Text>{t("inviteBody", status.user)}</Text>);
		const on = channels.filter((channel) => channel.on).map((channel) => `#${channel.name}`);
		return on.length === 0
			? card("channels", t("channelsTitle"), <Text>{t("channelsBody")}</Text>)
			: card("ready", t("readyTitle"), <Text>{t("readyBody", on.join(", "))}</Text>);
	}
	return (
		<Stack align="stretch" gap="medium">
			{next !== undefined && (
				<Card data-slack-step={next.step}>
					<Stack align="start" gap="small">
						<Heading level={3} size={5}>
							{next.title}
						</Heading>
						{next.body}
					</Stack>
				</Card>
			)}
			{channels.length > 0 && (
				<div>
					<RowHeading>{t("channels")}</RowHeading>
					<RowList data={{ "data-slack-channels": String(channels.length) }}>
						{channels.map((channel) => (
							<SwitchRow
								checked={channel.on}
								data={{ "data-slack-channel": channel.channel, "data-on": String(channel.on) }}
								description={channel.shared ? t("channelShared") : ""}
								disabled={edit === undefined || channel.shared}
								key={channel.channel}
								label={`#${channel.name}`}
								{...hrefOf(channel)}
								{...(edit === undefined || channel.shared
									? {}
									: {
											onChange: (on: boolean) =>
												void action.overlap((ctx) =>
													edit.switchChannel({ channel: channel.channel, on }, ctx),
												),
										})}
							/>
						))}
					</RowList>
				</div>
			)}
			{/* Set up, the bot's own rows; before, the card holds all there is to do. */}
			{token && (
				<div>
					<RowHeading>{t("bot")}</RowHeading>
					<RowList>
						<ValueRow label={t("tokens")} value={t("tokensSaved")} />
						{edit !== undefined && status.kind !== "failed" && (
							<>
								<InputRow
									data={{ "data-slack-replace": "bot" }}
									label={t("replaceBotToken")}
									onChange={setBotToken}
									onSubmit={save}
									placeholder={t("botTokenPlaceholder")}
									secret
									value={botToken}
								/>
								<InputRow
									data={{ "data-slack-replace": "app" }}
									label={t("replaceAppToken")}
									onChange={setAppToken}
									onSubmit={save}
									placeholder={t("appTokenPlaceholder")}
									secret
									value={appToken}
								/>
								<ActionRow
									data={{ "data-slack-replace-save": "" }}
									disabled={!savable}
									label={t("saveTokens")}
									onChoose={save}
								/>
							</>
						)}
						{edit !== undefined && (
							<ActionRow
								danger
								data={{ "data-slack-remove": "" }}
								disabled={action.pending}
								label={t("removeTokens")}
								onChoose={() => void action.run((ctx) => edit.removeTokens({}, ctx))}
							/>
						)}
						<SwitchRow
							checked={enabled}
							data={{ "data-slack-enabled": String(enabled) }}
							description={t("enabledHint")}
							disabled={edit === undefined || action.pending}
							label={t("enabled")}
							{...(edit === undefined
								? {}
								: {
										onChange: (on: boolean) =>
											void action.run((ctx) => edit.setEnabled({ enabled: on }, ctx)),
									})}
						/>
					</RowList>
				</div>
			)}
			<ErrorLine text={action.error} />
		</Stack>
	);
	/** The link to `channel`'s session, once it has one. */
	function hrefOf(channel: BotChannel): { readonly href?: string } {
		if (channel.session === null) return {};
		const href = links.href({ kind: "workspace", workspace: channel.session });
		return href === undefined ? {} : { href };
	}
}

/** The bot's status line under its name (see `BotStatus`): a refusal with its fix as a link. */
export function BotStatusLine({ held }: ThingSettingsProps<typeof BotKind, typeof STATUS_READ>) {
	const { t } = useBotMessages();
	const { status, app, channels } = held.data;
	return (
		<Text data-slack-status={status.kind}>
			{statusText(status, channels, t)}
			{status.kind === "failed" && status.why !== "other" && (
				<>
					{" "}
					<Link data-slack-fix="" href={appUrl(app)} rel="noopener noreferrer" target="_blank">
						{t("statusFix")}
					</Link>
				</>
			)}
		</Text>
	);
}

/** `status` in words (with how many channels the bot is in, once connected). */
function statusText(status: BotStatus, channels: readonly BotChannel[], t: T): string {
	switch (status.kind) {
		case "off":
			return t("statusOff");
		case "no-token":
			return t("statusNoToken");
		case "connecting":
			return t("statusConnecting");
		case "connected": {
			const where = channels.length === 0 ? t("statusNoChannel") : t("statusChannels", channels.length);
			return `${t("statusConnected", status.user, status.team)} · ${where}`;
		}
		case "failed":
			switch (status.why) {
				case "app-token":
					return t("statusAppToken");
				case "bot-token":
					return t("statusBotToken");
				case "scopes":
					return t("statusScopes");
				case "other":
					return t("statusOther", status.detail);
			}
	}
}

/** A link opening in a new tab, as a button. */
function Out(props: { href: string; data: string; children: ReactNode; primary?: boolean }) {
	return (
		<ButtonLink
			data-slack-action={props.data}
			hierarchy={props.primary === true ? "primary" : "secondary"}
			href={props.href}
			rel="noopener noreferrer"
			target="_blank"
		>
			{props.children}
		</ButtonLink>
	);
}
