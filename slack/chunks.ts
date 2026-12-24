// An answer split into messages of at most `limit` characters: at line breaks, a line longer than a
// message cut at a space where it can. A code block split across messages is closed at the end of one and opened again
// (with its language) at the start of the next, so each renders as code. No chunk starts with a blank line.

/** What closes a code block left open at a chunk's end. */
const CLOSE = "\n```";

/** Room kept on a line for a code block's opening line put before it in a new chunk. */
const FENCE_ROOM = 64;

/** `text` in chunks of at most `limit` characters (see the file's head); none for a blank text. */
export function chunks(text: string, limit: number): string[] {
	const normalized = text.replace(/\r\n/g, "\n").trim();
	if (normalized === "") return [];
	if (normalized.length <= limit) return [normalized];
	const room = limit - CLOSE.length;
	const out: string[] = [];
	let lines: string[] = [];
	/** The opening line of the code block open after `lines`; `undefined`: none. */
	let fence: string | undefined;
	/** Whether `lines` starts with a code block's opening line put there again. */
	let reopened = false;
	const emit = () => {
		const body = lines.join("\n");
		out.push(fence === undefined ? body : `${body}${CLOSE}`);
		lines = fence === undefined ? [] : [fence];
		reopened = fence !== undefined;
	};
	for (const line of normalized.split("\n").flatMap((each) => cut(each, Math.max(room - FENCE_ROOM, 20)))) {
		const content = lines.length > (reopened ? 1 : 0);
		if (!content && line.trim() === "") continue;
		if (content && lines.join("\n").length + 1 + line.length > room) {
			emit();
			if (line.trim() === "") continue;
		}
		lines.push(line);
		if (/^\s*```/.test(line)) fence = fence === undefined ? line.trim() : undefined;
	}
	if (lines.length > (reopened ? 1 : 0))
		out.push(fence === undefined ? lines.join("\n") : `${lines.join("\n")}${CLOSE}`);
	return out;
}

/** `line` in parts of at most `room` characters, cut at spaces where it can. */
function cut(line: string, room: number): string[] {
	if (line.length <= room) return [line];
	const parts: string[] = [];
	let rest = line;
	while (rest.length > room) {
		let at = rest.lastIndexOf(" ", room);
		if (at < room * 0.6) at = room;
		parts.push(rest.slice(0, at));
		rest = rest.slice(at).trimStart();
	}
	if (rest !== "") parts.push(rest);
	return parts;
}
