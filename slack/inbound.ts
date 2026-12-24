// A Slack message as the agent reads it: who wrote it and its words, Slack's markup (`<@U…>`, `<#C…|name>`, `<url|text>`,
// `&amp;`) written out, with what was shared or previewed in it (a forwarded message, a link's preview) and its files.

/** A file of a message (the fields read). */
export type SlackFile = {
	readonly id?: string;
	readonly name?: string | null;
	readonly title?: string | null;
	readonly size?: number;
	readonly mode?: string;
	readonly is_external?: boolean;
	readonly url_private?: string;
	readonly url_private_download?: string;
};

/** What a message shares or previews (the fields read). */
export type SlackAttachment = {
	readonly author_name?: string;
	readonly from_url?: string;
	readonly title?: string;
	readonly title_link?: string;
	readonly text?: string;
	readonly fallback?: string;
	readonly files?: readonly SlackFile[];
};

/** A message as Slack's events and history carry it (the fields read). */
export type SlackMessage = {
	readonly ts: string;
	readonly thread_ts?: string;
	readonly subtype?: string;
	readonly user?: string;
	readonly username?: string;
	readonly bot_id?: string;
	readonly bot_profile?: { readonly name?: string };
	readonly text?: string;
	readonly files?: readonly SlackFile[];
	readonly attachments?: readonly SlackAttachment[];
};

/** A mention of the bot as Slack's `app_mention` event carries it. */
export type SlackMention = SlackMessage & { readonly channel: string };

/** Message kinds people and bots write; any other (a join, a new topic) is Slack's own. */
const WRITTEN = new Set([undefined, "file_share", "thread_broadcast", "me_message", "bot_message"]);

/** The bot itself, as messages name it: its user's and its bot's id. */
export type Self = { readonly user: string; readonly bot: string };

/** Whether bot `self` wrote `message`. */
export function isOwn(message: SlackMessage, self: Self): boolean {
	return message.user === self.user || (message.bot_id !== undefined && message.bot_id === self.bot);
}

/** Whether a bot or an integration wrote `message`. */
export function isBot(message: SlackMessage): boolean {
	return message.bot_id !== undefined || message.subtype === "bot_message";
}

/** Whether `message` mentions user `user`. */
export function mentions(message: SlackMessage, user: string): boolean {
	return user !== "" && (message.text ?? "").includes(`<@${user}`);
}

/** `message`'s words without its mentions of user `user`. */
export function wordsWithout(message: SlackMessage, user: string): string {
	return (message.text ?? "").replace(new RegExp(`<@${user}(?:\\|[^>]*)?>`, "g"), " ");
}

/** The ids of the people `messages` were written by or mention. */
export function peopleOf(messages: readonly SlackMessage[]): Set<string> {
	const ids = new Set<string>();
	for (const message of messages) {
		if (message.user !== undefined) ids.add(message.user);
		const texts = [message.text, ...(message.attachments ?? []).map((each) => each.text)];
		for (const text of texts) for (const [, id] of (text ?? "").matchAll(/<@([A-Z0-9]+)/g)) ids.add(id!);
	}
	return ids;
}

/** Every file of `message`, those of a message shared in it included. */
export function filesOf(message: SlackMessage): SlackFile[] {
	return [...(message.files ?? []), ...(message.attachments ?? []).flatMap((each) => each.files ?? [])];
}

/** `file`'s name. */
export function fileName(file: SlackFile): string {
	return file.name ?? file.title ?? file.id ?? "file";
}

/** `text` with Slack's markup written out; a person's name through `nameOf`. */
export function plain(text: string, nameOf: (user: string) => string | undefined): string {
	return text
		.replace(/<@([A-Z0-9]+)(?:\|([^>]*))?>/g, (_whole, id: string, label?: string) => `@${nameOf(id) ?? label ?? id}`)
		.replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_whole, id: string, label?: string) => `#${label || id}`)
		.replace(/<!subteam\^([A-Z0-9]+)(?:\|@?([^>]*))?>/g, (_whole, id: string, label?: string) => `@${label || id}`)
		.replace(/<!([a-z]+)(?:[|^][^>]*)?>/g, (_whole, name: string) => `@${name}`)
		.replace(/<([a-z]+:[^|>]+)(?:\|([^>]*))?>/gi, (_whole, url: string, label?: string) =>
			label === undefined || label === "" || label === url ? url : `${label} (${url})`,
		)
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&");
}

/**
 * `message` as a paragraph of a batch, `Name (<@id>): words` (a bot's `Name (bot)`), the bot `self`'s mentions taken
 * out, what it shares or previews and its files after its words (`fileText` says where a file went); `undefined` for
 * one of Slack's own or one with nothing to read.
 */
export function paragraphOf(
	message: SlackMessage,
	self: Self,
	nameOf: (user: string) => string | undefined,
	fileText: (file: SlackFile) => string,
): string | undefined {
	if (!WRITTEN.has(message.subtype)) return undefined;
	const shared = (message.attachments ?? []).flatMap((each) => {
		const words = plain(each.text ?? each.fallback ?? "", nameOf).trim();
		const from = [each.author_name, each.title, each.from_url ?? each.title_link].filter(Boolean).join(", ");
		if (words === "" && from === "") return [];
		return [`[shared here${from === "" ? "" : `, ${from}`}]\n${words.replace(/^/gm, "> ")}`];
	});
	const words = plain(wordsWithout(message, self.user), nameOf)
		.replace(/[ \t]{2,}/g, " ")
		.trim();
	const text = [words, ...shared, ...filesOf(message).map(fileText)].filter((part) => part !== "").join("\n");
	if (text === "") return undefined;
	return `${authorOf(message, nameOf)} (${whoIs(message)}): ${text}`;
}

/** Who wrote `message`, by name. */
export function authorOf(message: SlackMessage, nameOf: (user: string) => string | undefined): string {
	const known = message.user === undefined ? undefined : nameOf(message.user);
	return known ?? message.username ?? message.bot_profile?.name ?? message.user ?? "Someone";
}

/** How the agent mentions `message`'s author, a bot marked. */
function whoIs(message: SlackMessage): string {
	const id = message.user === undefined ? "" : `<@${message.user}>`;
	if (!isBot(message)) return id === "" ? "unknown" : id;
	return id === "" ? "bot" : `bot, ${id}`;
}

/** Whether `message` links to a Slack message whose preview isn't there (Slack adds it a moment after the post). */
export function previewMissing(message: SlackMessage): boolean {
	return (
		(message.attachments ?? []).length === 0 &&
		/https:\/\/[a-z0-9.-]+\.slack\.com\/archives\//i.test(message.text ?? "")
	);
}
