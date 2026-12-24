// The Slack bot on the page: its kind's title and icon, no view of its own (it is configuration: its Settings face is
// where it is set up and watched), its Settings part and status line; the plugin's texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ForumIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { BotSettings, BotStatusLine, SETTINGS_READ, STATUS_READ } from "./bot-settings.tsx";
import { BotKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	thingPage(self, BotKind, {
		title: messages.message("kindTitle"),
		icon: ForumIcon,
		views: [],
		configuration: true,
		settings: { component: BotSettings, read: SETTINGS_READ },
		status: { component: BotStatusLine, read: STATUS_READ },
	});
	self.contribute(Translations, messages.translations);
});
