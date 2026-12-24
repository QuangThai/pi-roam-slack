// A Slack channel's id. Data only: every facet imports it.

import { type Brand, str } from "@earendil-works/pi-roam/v1";

/** A Slack channel's id (`C…`, an old private channel's `G…`). */
export type ChannelId = Brand<string, "piroam.slack.channel">;

/** A Slack channel's id as a schema (see `ChannelId`). */
export const ChannelId = str<ChannelId>({ min: 2, max: 32, pattern: "^[CG][A-Z0-9]+$" });
