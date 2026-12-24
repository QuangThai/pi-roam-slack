// A file name safe on every machine.

/** `name` as a file name anywhere: letters, digits, dots, dashes and underscores, at most 100 characters. */
export function safeName(name: string): string {
	const safe = name
		.replace(/[^A-Za-z0-9._-]+/g, "_")
		.replace(/^\.+/, "_")
		.slice(-100);
	return safe === "" ? "file" : safe;
}
