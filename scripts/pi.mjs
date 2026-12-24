// Pi Roam for this folder, for a machine whose own Node is older than it needs. `npm run pi -- <arguments>` runs the
// `pi-roam` of node_modules on Node 26 (npx fetches it once); `npm run deploy [-- --pi <name> | --dir <path>]` copies
// the plugin's own files into that Pi's plugins folder and applies them to it when it runs. The folder, not
// `plugin install`: that links the source, which Windows refuses without Developer Mode, and refuses this folder for
// the plugins inside its node_modules.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const NODE = "node@26.15.1";
const PLUGIN = "piroam.slack";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "node_modules", "@earendil-works", "pi-roam", "dist", "pi-roam.js");

/** Runs `pi-roam` with `args`; `read`: answers what it prints. */
function pi(args, read = false) {
	const io = read ? "pipe" : "inherit";
	const options = { encoding: "utf8", stdio: ["inherit", io, io] };
	const words = [bin, ...args];
	if (Number(process.versions.node.split(".")[0]) >= 26) return spawnSync(process.execPath, words, options);
	const npx = ["-y", "-p", NODE, "--", "node", ...words];
	if (process.platform !== "win32") return spawnSync("npx", npx, options);
	// Windows' npx is a script, which only a shell runs.
	return spawnSync(`npx ${npx.map((word) => `"${word}"`).join(" ")}`, { ...options, shell: true });
}

const [verb, ...args] = process.argv.slice(2);
if (verb !== "deploy") process.exit(pi(verb === undefined ? [] : [verb, ...args]).status ?? 1);

const paths = pi(["paths", ...args], true);
const plugins = /^plugins\s+(.+?)\s*$/m.exec(paths.stdout ?? "")?.[1];
if (plugins === undefined) {
	console.error(`Pi's plugins folder is unknown:\n${paths.stdout}${paths.stderr}`);
	process.exit(1);
}
const folder = join(plugins, "piroam-slack");
// Only a folder this script made is replaced.
if (existsSync(folder)) {
	const manifest = join(folder, "plugin.json");
	const name = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).name : undefined;
	if (name !== PLUGIN) {
		console.error(`${folder} is not this plugin: left as it is`);
		process.exit(1);
	}
	rmSync(folder, { recursive: true });
}
mkdirSync(folder, { recursive: true });
for (const file of readdirSync(root))
	if (/\.tsx?$|\.md$/.test(file) || ["plugin.json", "package.json", "LICENSE", "slack"].includes(file))
		cpSync(join(root, file), join(folder, file), { recursive: true });
console.log(`Copied to ${folder}`);
if (/^running/m.test(pi(["status", ...args], true).stdout ?? "")) process.exit(pi(["apply", ...args]).status ?? 1);
console.log("Pi isn't running: it loads the plugin when it starts.");
