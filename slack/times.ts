// Slack's message timestamps (`1700000000.000100`: seconds and six digits), which are also a message's id in its
// channel. Compared as whole numbers, never as floats, which would lose the last digits.

/** `ts` as a whole number of microseconds. */
function micros(ts: string): bigint {
	const [seconds = "0", fraction = ""] = ts.split(".");
	return BigInt(seconds) * 1_000_000n + BigInt(fraction.padEnd(6, "0").slice(0, 6));
}

/** Whether `text` reads as a message's timestamp. */
export function isTs(text: string): boolean {
	return /^[0-9]+\.[0-9]{1,6}$/.test(text);
}

/** Whether `a` is a later message than `b`. */
export function later(a: string, b: string): boolean {
	return micros(a) > micros(b);
}

/** The timestamp of a message written at `ms`. */
export function tsAt(ms: number): string {
	const whole = Math.floor(ms);
	return `${Math.floor(whole / 1000)}.${String(whole % 1000).padStart(3, "0")}000`;
}
