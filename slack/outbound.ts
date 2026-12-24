// An agent's words before they are posted: it may mention a person (`<@U…>`), never notify a whole channel, the whole
// workspace or a user group. Slack has no switch for that, so such a mention is written as plain words.

/** Keeps `@channel` from being read as a mention. */
const GAP = "\u200b";

/** `text` with every mention of a channel, of everyone or of a group made plain words (see the file's head). */
export function muted(text: string): string {
	return text
		.replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/gi, (_whole, name: string) => `@${GAP}${name}`)
		.replace(/<!subteam\^[A-Z0-9]+(?:\|@?([^>]*))?>/gi, (_whole, name?: string) => `@${GAP}${name ?? "group"}`)
		.replace(
			/(^|[^\w@])@(channel|here|everyone)\b/gi,
			(_whole, before: string, name: string) => `${before}@${GAP}${name}`,
		);
}
