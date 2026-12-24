# Goal

Someone mentions the bot in an internal Slack channel with a question, a forwarded message or a screenshot. An agent
working in the project's folder answers in that thread, with evidence, well enough that the person can use the answer
as it is. The bot never speaks where it wasn't asked, nor to another organization.

**Done** means every line below is checked, each by the check it names. A line is ticked only after that check was seen
to pass; one that failed or was never run stays open.

## The plugin, on a real Pi Roam server with a stand-in Slack

`npm run check`, `npm test`, `npm run test:page`; last run 2026-12-24 in WSL (Ubuntu, Node 26.15.1).

- [x] Types, lint and Pi Roam's plugin check find nothing
- [x] A mention is answered in the thread under it; two at once each under its own
- [x] A mention in an answered thread is answered by that thread's subagent
- [x] The agent gets what was written since the last mention, what was forwarded, link previews and files
- [x] A mention missed while offline is answered after reconnecting, once
- [x] Channels switched off or shared with another organization get no answer, also when shared later
- [x] `@channel` and the like notify nobody; the token goes only to Slack's hosts; bots can't loop
- [x] 👀 goes away when the answer comes, also for a question asked before a reconnect
- [x] A lost connection is tried again, and no answer is posted twice by that
- [x] Tokens of an app without the needed permissions are refused with their names
- [x] Settings lead through the setup, and never show a token again

## The plugin on Windows

- [x] `npm run deploy` puts it into a real Pi Roam, which loads it (throwaway Pi, 2026-12-24)
- [x] Pi's command runner for Windows runs `git`, `ls`, `grep` and reads a file in the project's folder (2026-12-24)
- [x] An agent with a real model does so in a session there (2026-12-24)

## Real Slack

- [x] The app has the scopes and events of `slack-app-manifest.json`, and is installed with them
- [x] Settings show "Connected to … as …" (2026-12-24)
- [x] The channel appears there after `/invite`
- [x] A question is answered in its thread: 👀 comes and goes, bold, lists, code and a table read well
- [x] A forwarded message with an image: the answer shows both were read; an attached image too
- [x] A pasted link to a message in a channel the bot isn't in: the whole message reached the agent (a typed link gets
  no preview from Slack, and the agent says it can't see the message)
- [x] A follow-up in the thread is answered there, knowing the first answer
- [x] An answer with `<@U…>` mentions the person; one over 11,000 characters arrives whole
- [x] `stop` stops a run; `status` answers
- [x] Questions asked at once each get their own answer (one run took two until `followUpMode` became one-at-a-time)
- [x] After Pi was stopped, asked and started again, the missed question is answered once

## The answers

- [x] An old question whose right answer is known gets that answer, with its code evidence (two questions, 2026-12-24)
- [x] A question about a screen is answered from the real local screen, with its screenshot (one question, 2026-12-24)
- [x] What wasn't checked is said to be unchecked, and nothing is written or sent anywhere but the thread

## Known and open

- On 2026-12-24 two end-to-end tests of the input file each hung once under load. One cause was found and fixed (a
  reaction marked by a connection already replaced). For the other, a reaction lost with its connection is a guess: it
  is tried again and logged now, and the file passed in every run since.
- A channel's session keeps the instructions it has read: after a change to a skill, tell the bot to read it again (seen
  2026-12-24: it answered by the old text until told).
