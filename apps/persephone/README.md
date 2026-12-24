# Persephone

Run named messaging agents on an existing OMP installation. The optional
[web gateway](#web-gateway) runs independently. Messaging never looks for
interactive sessions, forwards collaboration links, installs OMP, modifies
its settings or provisions LSPs, agents or worktrees.

## Standalone Discord apps

Each runs independently with its own bot token and an `app:` YAML file:
[Countku](../programmatic/countkusbot/README.md), [Haikusbot](../programmatic/haikusbot/README.md),
[Vidya](../ai/vidya/README.md) and [Wish upon a star](../ai/wish-upon-a-star/README.md).
Run `bun install --frozen-lockfile` from the repository root, then
`bun run persephone --config /path/to/app.yml serve`. Use `plan` to check the
schema without secrets or login. Only AI suggestions require OMP.

Serving an app beside your chat profiles takes a manifest instead of a second process: point
`--config` at a JSON file that names each service and points at the file that defines it.

```json
{
  "services": [
    { "name": "persephone", "config": "persephone.yaml" },
    { "name": "wish", "config": "wish.yaml", "enabled": false }
  ]
}
```

`serve` starts every enabled service and one Ctrl+C stops them; a name picks a subset, whether it
names a profile or a manifest service (`serve persephone wish`). `list`, `plan` and `doctor` reach
both kinds, so `doctor` reports which files it found before you restart anything. Configuration
paths resolve from the manifest's own directory, profile ids stay unique across the files, and
services served together share one state root and one OMP command. `enabled: false` keeps an entry
configured but out of every command, which is how a bot sits out a day. The shape ships as
[docs/yamls/manifest-example.json](../../docs/yamls/manifest-example.json).

## First private bot

[Messaging YAML, commands and migration](docs/messaging.md) · [Five-platform example](../../docs/yamls/messaging-example.yaml) ·
[one file per platform, every setting](docs/messaging.md#messaging-profiles)

From the repository root, with Bun, a Discord application and **OMP 19.6.1+** on PATH:

```sh
bun install --frozen-lockfile
bun run persephone init
# Edit ~/.config/persephone/config.yaml. Replace YOUR_DISCORD_USER_ID with your user ID.
# Enable Message Content Intent and supply DISCORD_BOT_TOKEN through your service environment or secret manager.
bun run persephone list
bun run persephone plan discord
bun run persephone doctor discord
bun run persephone serve discord
```

Invite the bot to a server with your account, allow DMs and send it a DM. The
starter has no host tools, no group rooms, and uses the directory where you ran
`init`. Change `cwd` to an absolute path to a trusted working directory. Start with
a dedicated OS account. Use `--config /absolute/path.json` to select another file.
Plain YAML and existing JSON profiles both work. Never put keys in the file or a shelf.

- `init` exclusively creates the starter. It never overwrites an existing file.
- `plan [ID ...]` validates the configuration and prints the effective grants,
  without invoking OMP, looking up credentials or contacting any service.
- `doctor [ID ...]` checks local paths, selected environment references,
  ripgrep where needed, and the installed OMP version for chat profiles. It
  does **not** authenticate against a provider, inspect the bot's remote
  permissions, or check a live model. For RoboOMP, it checks the Docker CLI
  and model file; see the separate setup guide for image and secret requirements.
- `setup ID` is only for [RoboOMP](ROBO.md). It prepares a local Compose manifest.
- `serve discord lounge` runs the two named profiles together. There is no
  automatic "start everything". Stop with Ctrl+C or SIGTERM. Run one foreground
  process per profile if they should restart independently; in a group a fatal
  startup/listener failure shuts down the group. Use your usual service manager.

## Web gateway

`serve PROFILE ...` neither builds nor starts the OMP Sessions dashboard.
To use it separately, run from the repository root with dependencies installed:

```sh
bun run build
bun run persephone web --dev-localhost
```

Open `http://127.0.0.1:4317` on the same computer (default port). Do **not**
forward this development listener. Use Ctrl+C to stop it.

For a phone, follow the source setup
and [Tailscale Serve instructions](../../docs/OPERATIONS.md#2-cli-and-daemon-installation).
`persephone web` runs the upstream gateway in the foreground with its own
`config.json`; don't run a second copy alongside an installed gateway service.
`persephone web serve-guidance` prints the configured Serve command without
starting it. See `persephone web --help` for options.

No messaging configuration, bot token or `init` is needed for the web gateway.
It lists OMP sessions published for collaboration, not messaging threads.
Use separate processes to keep both running; stopping one leaves the other alone.

## Profile choices

The `platforms` shortcut creates personal profiles. For explicit profiles, add objects to the `profiles` array. Give each a unique, stable lowercase
`id` (letters, digits, hyphens; start with a letter). Use separate service credentials.

| Kind | Input boundary | Authority |
| --- | --- | --- |
| `personal` | Sender grants, pairing and channel policy. Legacy JSON: exact IDs, DMs and configured rooms only. | Saved OMP session. Host authority depends on `access` below. |
| `discord-public` | Explicit guild, parent channel, mention/reply; no DMs. Optional `allow` narrows senders. | Fresh turn with selected host tools. No native OMP tools. |
| [`discussions`](DISCUSSIONS.md) | One repo, explicit bot mention, optional exact logins, new conversations and replies. | One read-only shelf and discussion replies only. No checkout changes, issues or PR writes. |
| [`robomp`](ROBO.md) | One repository and webhook per profile. | Separate upstream orchestrator with code execution and GitHub writes explicitly enabled. |

There is no limit on the number of profile definitions. Ports, resources and provider
quotas still apply. Use one profile per identity/repository pair. Do not share a bot
account with a different audience. See [Slack, Signal and BlueBubbles](PRIVATE.md)
and [Teams](TEAMS.md) for full personal configurations, sender IDs and scopes.
Private connectors are text-first; this isn't an implementation of every Hermes feature.

### Installed OMP and delegation

The top-level `omp` is an executable name or absolute executable path, not a
shell command. `model` is optional (for instance `provider/model`); by default
OMP selects its configured model. `persona` is a trusted instruction, not a
path. `modelEnv` is an optional list of provider key variable names, e.g.
`["ANTHROPIC_API_KEY"]`. The child receives an allowlist of path, home,
temporary directory and locale variables, plus those explicit model variables.
The home directory still gives OMP access to its **own** configuration and auth.
Keep transport credentials out of project files, global prompts and OMP's environment.

| Personal access | What the grant is for |
| --- | --- |
| `chat` (default) | Answers without built-ins, extensions, MCP, skills, project rules or automatic context files. |
| `read-host` | Adds OMP `read,grep,glob` for inspecting your machine. Read may access URLs and files beyond the checkout. |
| `edit-host` | Also adds `edit,write`. Can change files that another process executes. Use only with fully trusted senders. |
| `native-with-subagents` | Normal installed tool and extension policy, including shell, MCP and delegation where enabled. A child can act independently with host permissions. Treat as remote control of the account. |

A working directory is **not a sandbox**. Even a private bot replying in a group
may expose information to everyone there. No public profile can select personal
access. Use dedicated accounts/VMs, especially for native mode. Headless OMP is
not an interactive approval console. A timeout stops the RPC worker; it cannot
undo writes or revoke work already dispatched to another service.

### Discord public

See [docs/yamls/discord-public-example.yaml](../../docs/yamls/discord-public-example.yaml). Merge its
profile into your config, replace IDs and paths, and **remove** the optional `gate`, `shelves`,
`memoryDays`, `cards`, `drawings`, `mcp`, `computer`, `limit` or `renderBusy` you don't need. The example
deliberately opts in to thirty days of channel memory and a guest desktop. Use a separate
application and bot token for each profile. For example:

```sh
bun run persephone --config docs/yamls/discord-public-example.yaml plan example
bun run persephone --config docs/yamls/discord-public-example.yaml doctor example
bun run persephone --config docs/yamls/discord-public-example.yaml serve example
```

Grant View Channel and Send Messages, plus Read Message History for referenced
replies, archive catch-up and `discord.historyBackfill`. Add Send Messages in Threads for threads, Add Reactions for timeouts
and `_react` (without that grant every reaction, the timeout 🐢 included, is skipped silently, so
the bot only looks unresponsive), Embed Links for cards and Attach Files for drawings. No moderation
or member-list permissions. Message Content is off by default. Turn on that intent
in Discord and set `"messageContent": true` inside `discord` (personal:
`transport.options`) if you need replies whose content is unavailable without
an explicit mention. A role ping (`<@&id>`) is not one of those: only a member mention
(`<@id>`) or a reply addresses the bot, so a role that shares the bot's name is a dead
entry in Discord's picker. Text from bots and webhooks is ignored. Output doesn't
ping users or roles. The bot sees the sender's username and resolves user mentions to
`@username` from Discord's message metadata, without a member lookup. A thread uses
its parent's room grant but has its own history.

`discord.historyBackfill` (off by default) reads up to `discord.historyBackfillLimit`
messages ahead of the trigger from Discord itself and prepends them as context. Only
the same sender's messages survive: another user's text, a webhook, another bot,
another channel and anything the bot already answered are all cut, and the block is
capped at 8 KiB. Nothing is stored by doing it.

`discord.typingIndicator` (default true) keeps Discord's "is typing…" up while the turn
runs, on the same Send Messages grant as the reply; set it false to stay quiet until the
answer lands. A 👀 reaction on the triggering message comes with `reactions` (default
true), and both are replaced by ❌ or ✅ on the way out, so a slow turn is never silent.

`renderBusy` (unset by default) is for a machine where a second service holds the model this
profile answers from — a [Wish](../ai/wish-upon-a-star/README.md) bot stopping Basalt for the
length of a render is the usual case, and it exposes that handoff at a fixed path the connector
already knows. While it is held, an addressed message is answered with this sentence instead of a
turn that could only fail, and the message is kept for a day: the room got the sentence, and
`agent.<id>/state.sqlite`'s `held` table keeps who asked what, deduped by sender and wording. That
is a record, not a retry queue — nothing resends it on its own, and the person's next ping after the
model is back is answered normally. The handoff is asked per message and never cached, so the profile
comes back by itself the moment the render posts. The gate is behind the check, because the gate
would have to ask that same absent model. Unset, the connector never asks what else is using the
machine and behaves exactly as it did. A handoff directory this process cannot read fails open: the
profile answers as before and says once on stderr why the check is off.

`memoryDays` (default 0) files the channel log as Markdown: one directory per channel or
thread and one file per UTC day under `agent.<id>/archive/`, each entry a
`### <time> · <author> · <message id>` header over the text. That directory is the
reserved `discord` shelf root. All three shelf tools see only the current channel
or thread and skip expired messages, even before pruning. With Message Content
enabled, this includes ordinary human posts in configured rooms as they arrive,
without triggering replies or classification. The profile's sender allowlist
applies both live and during catch-up. A declined turn leaves only an ID
claim to keep the same post out of catch-up. Only claimed
`(room, id)` pairs go in SQLite, so starting after
downtime reads each room's recent backlog from Discord once and files what is missing
without duplicating anything; a room whose backlog cannot be read just leaves the log
partial. Bots, webhooks and embed-only messages are not filed, replies are filed under
`a<id>`, and one day stops at 2 MiB, so a very loud channel loses its tail rather than
its week.

| Tool | When exposed and what it sees |
| --- | --- |
| `_read`, `_search` | Configured roots and/or room history. Empty path lists roots. Read up to 500 numbered lines, negative offsets from end. Rust regex via `rg` (5 s, 60 hits, 10 per file). Up to 4 MiB per source file. `_search` walks the configured roots in config order and `discord` last, so a common word is answered from docs before the channel log can fill the 60-hit budget. |
| `_recall` | Only with `memoryDays`. Literal case-insensitive query and author substring (with or without @). Search retained messages newest first, 10 results by default, up to 30. Use `discord`, the room path, or a dated file listed by `_read`. |
| `_react` | Default on, turn off with `reactions: false`. Three Unicode reactions on the triggering question (1). Timeout notification is independent. |
| `_card` | `cards: true`. Up to two Discord Components V2 cards with text, separators, HTTPS galleries and link buttons. Links and media may contact third parties. |
| `_draw` | `drawings: true`. Self-contained SVG geometry/text with viewBox, no references or CSS. PNG by default; `animated: true` sends a looping AVIF. The model sees a PNG preview. Redrawing the same name replaces a draft. Up to three drawings per turn. |
| `computer` | Optional [disposable guest](DESKTOP.md): 12 actions, including Bash, GUI control and screenshot sharing. Never the connector host. |
| `mcp` | Optional controller **in place of** the desktop: web-use without a VM. `mcp.only` lists MCP servers already registered in OMP's own settings and passes `--only-mcp`, so every other discovered server stays unloaded; their tools arrive as `mcp__<server>_<tool>`, one underscore. That branch replaces `--no-tools`, so it pins the rest itself: `--tools` carries exactly the built-ins in `mcp.tools` and `--no-lsp --no-extensions` go with it, so an unset `mcp.tools` means no built-in at all and nothing from your OMP settings. MCP arrives per server, so an `mcp__` name in `mcp.tools` is refused. `mcp.env` passes non-secret configuration to those children (a local service URL, say); credentials stay in `modelEnv`. |

For animation, put libavif's `avifenc` on the gateway's PATH (Arch: `libavif`).
Check `animatedDrawings` with `bun run persephone plan` before starting the bot.
Static PNG needs no encoder. Embed `<animate attributeName="cx" values="12;84;12"
dur="2s"/>` inside a circle, for example. Use numeric geometry or opacity,
six-digit hex fill/stroke colors or `animateTransform` (rotate, translate, scale,
skewX/Y). Tracks start together and repeat over the longest duration; use a
common period for seamless playback. Limits: 6 seconds, 60 frames, 512 px,
2 MB. Discord clients may display the attachment as a download.

**Publish only curated, immutable trees**. A shelf is readable by anyone
authorized to ask the bot. Use a dedicated read-only export, never your home
directory, private working tree or credentials. Hidden paths and links are
rejected; that's not protection against private content in visible files, hard
links, mounts, or a writer racing file reads. Keep the installed `rg` on PATH.

### System One

Optional on every messaging profile. Set the full `gate.url` (e.g. your Basalt
`/v1/systemone`), `instructions`, and optionally `keyEnv` for bearer auth.
Only use a trusted endpoint: it receives the message text before OMP does.
There is one request with `state`, `model` (default `jev-latest`) and
`questions.admit` of type `noul`. The gate compares `answers.admit.noul`
(P(true), not winning confidence) to `minNoul` (default 0.5) — but only when the
profile has no `categories`, where that floor is the sole signal. With
`categories` the chosen id decides and the score never declines.

Optional `tones` add a `choice` question to the same request. A recognized
choice selects a local instruction for the `{{tone}}` slot, or appends it when
the slot is absent. Invalid, negative or unavailable decisions never run OMP
or enter recall. Classification is **not** a substitute for sender authorization.

Optional `categories` add one `choice` question to the same request: `entries`
of `id`, `criteria` and optional `instruction`, plus `success`, the ids allowed
through. An admitted id runs normally. A rejected id answers with its own
`instruction` when it has one — a nudge rather than a blocker, so a hostile
message can still get one dry correction instead of silence — and is declined
when it has none. An id you didn't list is declined, so a model that invents a
category never buys its own way in. Choice questions get 15 seconds instead of
10. `success` must name listed ids; the rest stay manual.

### Desktop guest

See [Ubuntu Docker and Omarchy VM setup](DESKTOP.md). Adding the optional
`computer` object grants code execution as the guest user. The connector and
the model process remain outside the guest. The public example leaves it off.
Never put personal accounts, tokens, host files or your normal desktop there.

## State and delivery

- `root` defaults to `~/.local/state/persephone`. Use an absolute, private,
  owner-controlled path on local storage. Protect its ACLs on Windows. It
  contains a separate SQLite database per connector, personal OMP session
  files and RoboOMP setup files. Do not reuse an ID for another audience.
- Personal sessions use [private or workspace storage](docs/messaging.md#conversations).
  Only workspace sessions appear in the normal `omp --resume` picker.
  They are partitioned by profile, transport settings, access,
  cwd, model, persona, guild and room. YAML messaging profiles share threads by default; explicit JSON profiles also partition by sender. A change to these can
  start a fresh conversation. Personal transcripts aren't governed by the
  public history TTL. Public and board turns use `--no-session`.
- Memory is opt-in and scoped to one channel or thread. Anyone authorized there
  can retrieve other participants' retained messages, and the log is plaintext
  under the profile's 0700 state directory: a state backup carries the channel
  text. Remove `memoryDays` and restart to stop keeping it, and delete the
  profile's `archive/` directory to clear what is there. Expired days are
  filtered on read and pruned at startup and hourly while serving. No promise of
  secure erasure from backups, provider records or native OMP logs.

- Per profile: `concurrency` 1–16 (default 2), 64 waiting turns, four waiting
  per sender. One active turn per personal conversation or public Discord
  sender. Overflow is dropped. Receipts are hashed and held for seven days,
  claimed before execution, not replayed after crashes or uncertain delivery.
  The queue itself is in memory. This favors avoiding duplicate edits over
  guaranteed delivery.
- `timeout` (180 seconds) covers classification and agent work. On expiry
  discard queued messages from the sender, block new ones for `cooldown`
  seconds (default 60), and attempt a 🐢 reaction on Discord or send a text
  notice elsewhere. A separate delivery budget applies to completed answers.
  Cross-service requests already accepted by a provider cannot be recalled.
- `limit` (public profiles only) caps accepted questions per sender: `minutes`
  1–1440 and `maxPerWindow` 1–1000. What the gate declines never counts against
  the window. On the first question past the cap, discard that sender's queued
  messages, attempt one 🐢 reaction (a text notice elsewhere) and mute the sender
  until its oldest counted question ages out of the window, so the turtle lands
  once per window rather than per message. Mutes survive a restart; admitted
  turns that later fail still count, so a looping error cannot spend the budget
  again. Counting is independent of `memoryDays`: a profile with no stored
  history still rate limits.

## Integration notes

This checkout descends from [OMP Session Gateway 0.14.1](https://github.com/carrythroughsystems/omp-session-gateway/tree/9c81a766255e08b51de19fe98b28ba45a670a577).
That gateway discovers live sessions for an encrypted browser client.
Persephone messaging owns a fresh local stdio worker per request. It neither
discovers nor controls interactive sessions. Upstream's web-client compatibility
pin is independent. This source CLI is not in the upstream release binary.

The [Hermes messaging](https://hermesagent.com/docs/user-guide/messaging)
and [Discord](https://hermesagent.com/docs/user-guide/messaging/discord)
adapters informed routing, explicit sender boundaries and separate bot
identities. No Hermes process, old Persephone config, injected settings, or
session importer is needed. Recreate your grants deliberately with `init`,
`plan` and the connector guides, then stop any old listener on the same token
before serving.

The [OMP RPC contract](https://github.com/can1357/oh-my-pi/blob/21e16456d8682cc08521a0eff73fc6e2cb1ad1f3/docs/rpc.md)
provides host-defined tools, so there is no ACP permission shim. The CLI checks
the installed version, negotiates v2, suppresses streaming telemetry on the pipe,
checks registered tools, waits for prompt completion and session settlement, then
requests final text. Acknowledgment alone never counts as an answer. We encode
file mentions in chat JSON because OMP would otherwise expand them before tool
dispatch. Restricted runs use `--no-tools` even with a native allowlist:
`--tools` alone doesn't exclude extensions.

For development run `bun test apps/persephone` from the checkout root.
Fixtures use local protocol doubles, synthetic credentials and temporary state,
not live model calls or bot accounts.
