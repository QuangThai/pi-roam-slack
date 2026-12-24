// The Slack plugin on the server: the bridge (`bridge.ts`), the relay each bridged session's worker reports to, and
// the bot kind, whose state and methods are its bot's slice of the bridge. The things layer admits; nothing here checks a
// caller.

import {
	type Admission,
	allow,
	constant,
	defineFacet,
	deny,
	type PiRoamPrincipal,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { serveBridge } from "./bridge.ts";
import { BotKind } from "./contract.ts";
import { type BotView, SlackBridge } from "./own.server.ts";
import { SlackRelay } from "./own.ts";

/** What a bot shows before the bridge has its row (a make under way). */
const NONE: BotView = { status: { kind: "no-token" }, token: false, app: "", enabled: true, channels: [] };

const OWN_WORKER: Admission<Record<string, never>> = allow({});
const NOT_OWN: Admission<never> = deny("slack: a session's own worker only");

export default defineFacet((host) => {
	serveBridge(host);
	host.serve(
		SlackRelay,
		({ session }, _principal, _admitted, self) => {
			const bridge = self.get(SlackBridge, {});
			return {
				bridge: self.derive([bridge.sessions], ([sessions]) => sessions[session] ?? null),
				ended: async (report, ctx) => {
					await bridge.ended({ session, report }, ctx);
					return null;
				},
				sendFile: (file, ctx) => bridge.sendFile({ session, ...file }, ctx),
			};
		},
		{
			admit: ({ session }: { readonly session: SessionId }, principal: PiRoamPrincipal) =>
				constant(principal.kind === "worker" && principal.session === session ? OWN_WORKER : NOT_OWN),
		},
	);
	thingServer(host, BotKind, {
		implement: ({ thing, self }) => {
			const bridge = self.get(SlackBridge, {});
			// One slice for every member a caller is given, declared by whichever builder runs first.
			let view: ReturnType<typeof slice> | undefined;
			const slice = () => self.derive([bridge.bots], ([bots]) => bots[thing] ?? NONE);
			const own = () => {
				view ??= slice();
				return view;
			};
			return {
				status: () => self.derive([own()], ([now]) => now.status),
				token: () => self.derive([own()], ([now]) => now.token),
				app: () => self.derive([own()], ([now]) => now.app),
				enabled: () => self.derive([own()], ([now]) => now.enabled),
				channels: () => self.derive([own()], ([now]) => now.channels),
				setTokens: (tokens, ctx) => bridge.setTokens({ bot: thing, tokens }, ctx),
				removeTokens: (_args, ctx) => bridge.removeTokens({ bot: thing }, ctx),
				setEnabled: ({ enabled }, ctx) => bridge.setEnabled({ bot: thing, enabled }, ctx),
				switchChannel: ({ channel, on }, ctx) => bridge.switchChannel({ bot: thing, channel, on }, ctx),
			};
		},
		/** The bot's row, before the commit that makes it: its sessions go where it was made, for its maker. */
		making: async ({ thing, workspace, by }, ctx) => {
			const owner = by.kind === "person" ? { owner: by.person } : {};
			await (await ctx.get(SlackBridge, {})).made({ bot: thing, workspace, ...owner }, ctx);
		},
		/** Its rows go with it (its tokens' secret goes with the thing); safe to repeat. */
		deleted: async (thing, ctx) => {
			await (await ctx.get(SlackBridge, {})).clear({ bot: thing }, ctx);
		},
	});
});
