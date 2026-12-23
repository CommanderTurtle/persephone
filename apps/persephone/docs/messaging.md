# Messaging profiles

Use [the five-platform example](../../../docs/yamls/messaging-example.yaml) as a menu. Enable a
platform, supply its credentials in the environment and run it by name.

One file per platform, every setting that platform reads, each checked by
`bun run check:examples`: [Discord personal](../../../docs/yamls/discord-personal-example.yaml) ·
[Discord public bot](../../../docs/yamls/discord-public-example.yaml) ·
[Slack](../../../docs/yamls/slack-example.yaml) · [Signal](../../../docs/yamls/signal-example.yaml) ·
[Teams](../../../docs/yamls/teams-example.yaml) · [BlueBubbles](../../../docs/yamls/bluebubbles-example.yaml).

Point `--config` at a [manifest](../../../docs/yamls/manifest-example.json) instead of one file and it
starts every enabled service the manifest lists — messaging profiles and standalone Discord apps
alike — in one process, with `serve NAME` picking a subset.
You can use the familiar [Hermes messaging](https://hermesagent.com/docs/user-guide/messaging)
blocks without installing Hermes. This is a messaging configuration, **not** an
importer for an entire Hermes home directory, plugins or sessions.

```yaml
persephone:
  cwd: /srv/garden
  access: chat
  persona: "Keep answers short. {{tone}}"
group_sessions_per_user: true
thread_sessions_per_user: false
unauthorized_dm_behavior: pair
models: [local/small, local/large]
personalities:
  editor: "Check grammar first. Explain important edits."
platforms:
  discord:
    enabled: true
    token: ${DISCORD_BOT_TOKEN}
    allowed_users: ["123456789012345678"]
    allowed_channels: ["900000000000000001"]
    home_channel: {chat_id: "900000000000000001", name: "Garden"}
    extra:
      require_mention: true
      auto_thread: true
    channel_overrides:
      "900000000000000001":
        model: local/small
        system_prompt: "You are the garden's editor. {{tone}}"
  slack:
    allowed_users: [U01234]
    persephone:
      id: studio
      persona: "Help the studio plan its releases."
```

```sh
bun run persephone list
bun run persephone plan discord studio
bun run persephone doctor discord studio
bun run persephone serve discord studio
```

| Setup | Process environment | Transport |
| --- | --- | --- |
| [Discord](discord-flags.md) | `DISCORD_BOT_TOKEN` | Gateway + REST, threads and reactions |
| [Slack](private-flags.md) | `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN` | Socket Mode |
| [Teams](teams-flags.md) | `TEAMS_CLIENT_ID`, `TEAMS_TENANT_ID`, `TEAMS_CLIENT_SECRET` | Signed Bot Framework messages to loopback |
| [Signal](private-flags.md) | `SIGNAL_ACCOUNT`, `SIGNAL_HTTP_URL` | signal-cli events and JSON-RPC |
| [BlueBubbles](private-flags.md) | `BLUEBUBBLES_SERVER_URL`, `BLUEBUBBLES_PASSWORD` | Local webhook or polling |

## Reading a configuration

- `init` creates `~/.config/persephone/config.yaml`. Existing `config.json` or
  `config.yml` also work. With multiple files choose one with `--config FILE`.
  An explicit `init --config file.json` produces the original JSON starter.
- Use either `platforms.discord:` (nested as above) or a top-level `discord:`
  block. A declared platform is enabled unless `enabled: false`. A credential
  alone does not enable anything. Disabled entries are skipped. Put platform
  options inline or in `extra`, not both. Unknown active settings fail closed.
- Give each profile a unique ID. Top-level `persephone` sets personal defaults;
  per-platform `persephone` overrides them. Default: ID = platform, cwd =
  launch directory, chat only, timeout 180 s, cooldown 60 s, concurrency 2.
  Set a stable absolute cwd for durable sessions. For provider credentials
  explicitly forwarded to OMP, see [access modes](../README.md#installed-omp-and-delegation).
- Plain YAML only, up to 1 MiB. Quote IDs and phone numbers. No executable tags,
  duplicate keys, anchors as merge sources, shell evaluation or general interpolation.
  Use `${NAME}` in credential fields, not a raw key. Never put secrets in instructions.
- Keep existing explicit `profiles` in the same file for independent identities,
  [public Discord](../README.md#discord-public), [Discussions](../DISCUSSIONS.md)
  and [RoboOMP](../ROBO.md). These don't inherit messaging defaults.
  Existing personal profiles without a `messaging` block keep their old session
  IDs, routing, flags and tool policy. Converting to a platform block creates a
  separate session namespace; it never imports another profile's conversations.

## Who gets in?

Set `allowed_users` to exact IDs or a comma-separated list. Otherwise the
connector reads `<PLATFORM>_ALLOWED_USERS`. `GATEWAY_ALLOWED_USERS` is additive.
Discord may also authorize verified roles. `allow_all_users` (also
`<PLATFORM>_ALLOW_ALL_USERS`, or `GATEWAY_ALLOW_ALL_USERS` without a sender
list) and the user wildcard are chat-only. Avoid these in a private setup.

`direct` defaults to true. `allowed_channels` (alias `rooms`, or
`<PLATFORM>_ALLOWED_CHANNELS`) limits groups, not DMs. Omit the list to
use the connector's normal addressing rules in all rooms; set `rooms: []` to
disable group delivery. A free-response room changes mention requirements,
not who is allowed. Signal groups also require the Signal group filter.

For unknown DMs, `unauthorized_dm_behavior` defaults to `pair`. Use `ignore`
for silence or `decline` with optional `unauthorized_dm_decline_message` for
one reply per day. Unknown groups never receive pairing codes.

```sh
bun run persephone pairing list discord
bun run persephone pairing approve discord ABCD2345
bun run persephone pairing revoke discord FINGERPRINT
```

Verify the person privately before entering their code. Approval grants that
profile's access, including host tools if configured. Codes are one-use, salted
and hashed, valid for one hour, with at most three outstanding. Five failed
attempts lock approval for up to an hour. The list shows fingerprints, not raw
identities or codes. Approval is scoped to the profile ID, transport settings,
working directory and access. Changing those settings can require re-pairing.
Revocation stops subsequent admission by pairing; remove any other grants too.

## Conversations

`persephone.cwd` selects an absolute workspace. Set it globally or under
`platforms.<name>.persephone` to override it for one connector. New starters use:

```yaml
persephone:
  cwd: /srv/projects/example
  sessionStore: workspace
```

After the first completed reply, run `omp --resume` in that directory as the
same OS user. Close the interactive session before sending another message.
The CLI and connector share this history, including any text you add locally.
Use only with trusted participants. This doesn't publish a web session.

Omitting `sessionStore` keeps existing installations on `private` storage in
Persephone's state directory. Switching stores starts a separate conversation
list; switching back restores the old list. No copying or importing is done.
Public and discussion profiles never save OMP sessions.

Controls apply to the current conversation. By default a DM is private, group
sessions are per user (`group_sessions_per_user: true`) and threads are shared
(`thread_sessions_per_user: false`). Participants in a shared thread can manage
that thread's conversation. Use both flags set to true for separate histories.
No timer resets conversations. OMP owns its history and context compression.

| Command | Behavior |
| --- | --- |
| `/help`, `/status`, `/whoami` | Available controls, current session and local permission level. |
| `/new [title]`, `/reset` | Start fresh. Replace with `reset_triggers`. Old sessions remain resumable. |
| `/title [name]`, `/resume [name or number]` | Name or find a session here. Lists the 20 most recently selected; `full` or `search words` lists up to 100. |
| `/model [provider:model]` | Choose from `models`; `default` or `reset` restores the channel choice. With an explicit base model, `--once` selects only your next prompt in this process. |
| `/reasoning [level]` | OMP effort: none, minimal, low, medium, high, xhigh, max, persistent, auto or reset. Doesn't display private reasoning. |
| `/queue message`, `/steer guidance` | Queue a normal turn, or guide your own running turn. A steer that can't start queues instead. |
| `/btw question` | Ask OMP a contextual side question. OMP saves a side record without injecting it into the main conversation. |
| `/bg prompt` | Run separately without reading or saving the conversation. Uses the same permissions and concurrency budget. |
| `/personality [name]` | Append a configured personality. `none` removes it. |
| `/stop` | Cancel active and queued work for this chat, without a timeout cooldown. |
| `/usage`, `/insights`, `/compress` | OMP session totals, a breakdown of messages, tool calls, tokens and cache usage for this session only, or context compression. |
| `/undo`, `/retry` | Rewind the current speaker's last turn on the active branch. Never reverses external effects. Retry is disabled with host tools or a classifier. |

Use text commands, not commands targeting an interactive OMP terminal. Channel
settings resolve by thread ID, then parent channel. `channel_overrides` accepts
`model`, `provider`, `system_prompt` and `allow_silence`. A channel system prompt
replaces the persona; `channel_prompts` adds guidance. Only a standalone silence
marker such as `NO_REPLY` or `[SILENT]` is suppressed with `allow_silence: true`. Otherwise it becomes a
notice. Channels use installed OMP provider names.

`busy_input_mode` defaults to `queue`. Use `steer` to guide a running turn
with regular text, or `interrupt` to stop it and run the new prompt. Both
require the corresponding command permission and the original sender.
Messages requiring classification always queue for their own decision.
Explicit `/queue` bypasses neither the sender nor the classifier checks.
One background lane per sender per conversation permits parallel work if the
profile has capacity. `/stop` also cancels your background lane in this chat.

## Team controls

Use `platforms` or `gateway.platforms`. The same keys work directly under a
platform or inside `extra` (not both). Example with a trusted operator and a teammate:

```yaml
gateway:
  platforms:
    discord:
      allowed_users: ["12", "34"]
      allowed_channels: ["100"]
      extra:
        group_allow_from: ["12", "34"]
        allow_admin_from: ["12"]
        group_allow_admin_from: ["12"]
        group_user_allowed_commands: [status, usage]
      persephone:
        access: read-host
        gateUsers: ["34"]
        gatedAccess: chat
        gate:
          url: http://127.0.0.1:9000/v1/systemone
          instructions: Answer questions about this project.
```

`group_allow_from` replaces sender admission in rooms, not DMs. Pairing is
DM-only. Admin lists restrict commands independently in DMs and groups;
empty or omitted lists leave commands open to admitted users. Non-admins
keep `/help`, `/commands`, `/whoami` and the listed commands. The DM list
`user_allowed_commands` falls back to `group_user_allowed_commands` when empty.
Admin status never grants admission or tools.

With a [System One gate](../README.md#system-one), omit `gateUsers` to classify
everyone. With a selection, only explicitly admitted IDs outside the selection
skip classification. Role-only, paired and wildcard-only users still pass through
the gate. Gated conversations are separate even in shared threads. `gatedAccess`
can reduce the profile's tool access, never increase it. A rejected category with
a nudge gets a disposable chat-only turn. `/stop` uses command permissions
directly so it can cancel work even if the classifier is down.

## Delivery and scope

`reply_to_mode` is `first`, `all` or `off` for connectors with reply references;
an existing thread stays a thread. Set `home_channel` to an ID, or an object with
`chat_id`, optional `name` and supported `thread_id`. The environment equivalents
are `<PLATFORM>_HOME_CHANNEL` and `<PLATFORM>_HOME_CHANNEL_THREAD_ID`.

```sh
printf '%s\n' 'Build finished.' | bun run persephone send discord
```

Only the local CLI can initiate home delivery. No arbitrary destination is
accepted from a model or chat. Like replies, an ambiguous send is not retried.

Persephone implements the five text connectors and OMP session controls, not
Hermes plugins, voice and attachment processing, meeting automation, scheduled
delivery, offline replay, or remote approval of shell commands. These are not
silent switches. See each connector guide for its exact flags and differences.

Reference points: [Hermes transport configuration](https://github.com/NousResearch/hermes-agent/tree/921a9e6a9efa7e04e414e4a7248e45777b517014/gateway),
[OMP RPC](https://github.com/can1357/oh-my-pi/blob/5aef6af1a0f7756e1fbd98d9a6df8da257bdbc9a/docs/rpc.md)
and [OMP Companion's SDK loader](https://github.com/ataberkus/omp-companion/blob/3ba268be312a9337f84403334a4854d192bf1d2b/companion/omp-sdk.mjs).
Persephone uses the installed CLI instead of maintaining its own SDK snapshot.
