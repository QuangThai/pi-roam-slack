# Slack

A Slack bot for Pi Roam: people mention it in a channel, and an agent working in your folder answers in the thread. Each
channel you switch on has a session of its own; each follow-up thread has a subagent that knows the channel's talk.

Modelled on [pi-roam-discord](https://github.com/badlogic/pi-roam-discord).

## Install

```sh
git clone https://github.com/QuangThai/pi-roam-slack.git
cd pi-roam-slack
```

Then, in that folder, on the machine Pi Roam is to run on (any Node; Pi Roam's own Node 26 is fetched once):

```sh
npm install --ignore-scripts
npm run deploy      # copies the plugin into Pi's plugins folder; run it again after a change
npm run pi          # starts Pi in the background and prints the link to open
npm run pi -- stop
```

`pi-roam plugin install <repository>` works too, from a git repository (not from this folder: its `node_modules` holds
Pi Roam's own plugins). On Windows it needs Developer Mode.

The plugin has no runtime dependencies: it talks to Slack with Node's `fetch` and Pi Roam's WebSocket. Slack needs no
address of yours (Socket Mode: the bot connects out).

## Set up

The bot's Settings in Pi show the next step at the top.

1. **Add the bot in Pi.** Open the project whose folder, machine and model the agents should use (you need Admin there),
   then **+ New → Slack bot**.
2. **Make a Slack app for it.** Press **Create the Slack app**: Slack opens with the permissions filled in. Use an app
   nothing else connects with: Slack splits an app's messages between the programs connected to it.
3. **Get two tokens.** *Install App* gives the bot token (`xoxb-…`). *Basic Information → App-Level Tokens* gives the
   app-level token (`xapp-…`), with the scope `connections:write`.
4. **Paste both in Settings and save.** They are kept in Pi's Secrets and are never shown again.
5. **Invite the bot** in the Slack channel (`/invite @<bot>`), then **switch the channel on** in Settings.

An app you already have works too: replace its manifest (*App Manifest* on its page) with
[`slack-app-manifest.json`](slack-app-manifest.json), then install it again. The file has `org_deploy_enabled` on, as
Slack's templates do, because Slack refuses to turn it off again; set it to `false` for an app that has it off.

| Bot scope | For |
| --- | --- |
| `app_mentions:read` | hearing its mentions |
| `channels:history`, `groups:history` | reading what was written around a mention |
| `channels:read`, `groups:read` | the channels it is in, and whether one is shared with another organization |
| `files:read`, `files:write` | reading attached files, sending files |
| `chat:write`, `reactions:write` | answering, 👀 while it works |
| `users:read` | people's names |

## Use

- **Ask:** mention the bot with your question, a pasted link to a Slack message, a forwarded message, or files. Paste
  the link rather than typing it: Slack then attaches the message itself (for a private one it asks first: Send), and
  the bot reads it though it isn't in that channel. A link without the message under it tells the bot nothing. It reads
  everything written there since its last mention (at most 200 messages; 50 the first time).
- **It works:** 👀 on your message until the answer comes, in the thread under your question. Questions in one channel
  wait for each other.
- **Add to it:** mention the bot in the thread. While it still works on that question, your message reaches it at its
  next step. Afterwards the thread's own subagent answers.
- **Commands:** `@bot stop`, `@bot status`, `@bot compact`, for the channel or, in a thread, for its subagent.
- **Files:** at most 20 per mention, 25 MiB each, saved on the agent's machine. Agents send one with
  `piroam__slack__bot__send_file({ path, message? })`.
- **Nothing to say:** an agent that answers exactly `NO_REPLY` posts nothing.

What the agent knows and how it answers is the project folder's affair (`AGENTS.md`, `.agents/skills`), not this
plugin's.

## Security

- **Everyone in a channel you switch on can drive its agent**, with the tools, folder, machine and sign-ins of the
  project the bot is in. Switch on only channels whose every member may do that.
- What people write, forward and attach is untrusted, and an agent can be misled by it. Give the project only the access
  its answers need, or a sandboxed machine.
- **Channels shared with another organization (Slack Connect) are never answered in**, also when one becomes shared
  later: checked at every mention and again before posting.
- `@channel`, `@here`, `@everyone` and user groups in an answer notify nobody.
- The bot token is sent only to Slack's API and file host. On Windows, Pi Roam keeps its vault's key beside its data,
  protected only by your Windows account.
- Other bots can start at most 3 runs in a row before a person has to write.

## Limits

- No direct messages, no slash commands; edits, deletions and reactions are not followed.
- Answers are posted when a run ends, not streamed.
- A pasted link or a forwarded message brings that one message, not the rest of its thread.
- A session keeps the project instructions it has read: after changing a skill, tell the bot to read it again.
- After an outage the bot catches up on the newest missed mention per channel, and per thread it was mentioned in during
  the last 7 days (at most 30). A mention missed in a thread it never answered in stays unanswered: mention it again.
- While a thread's subagent is being started, its messages wait in memory: a restart then loses them.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test            # unit and end-to-end tests: a real Pi Roam server, a model of canned answers, a stand-in Slack
npm run test:page   # the Settings part
```

On Windows, `plugin check` and the end-to-end tests need symlinks (Developer Mode), or run them in WSL.
`PI_SLACK_API_URL` and `PI_SLACK_FILES_URL` name other addresses for Slack's (the tests' stand-in).
[GOAL.md](GOAL.md) says what "done" means and what has been checked.
