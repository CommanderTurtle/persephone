# Personal Discord

Use a dedicated Discord application. Enable **Message Content Intent** in its bot settings,
invite it with View Channels, Send Messages and Read Message History, and export
`DISCORD_BOT_TOKEN` to the gateway process. Add Create Public Threads and Send Messages in
Threads for automatic threads, and Add Reactions for status. No administrator permission is
needed. Keep the public bot on its own token and `discord-public` profile.

```yaml
discord:
  allowed_users: ["900000000000000003"]
  allowed_channels: ["900000000000000001", "900000000000000002"]
  free_response_channels: ["900000000000000002"]
  channel_prompts:
    "900000000000000002": "Keep answers short in the help channel."
  allow_mentions: { users: false, replied_user: false }
  unauthorized_dm_behavior: ignore
```

In this example, mention the bot in the first channel to start a thread. Talk directly
in the second channel for inline replies. A DM from the listed user also works.
Only after admission can a request trigger a thread, reaction, history scan or typing.

## Settings

Use numeric Discord IDs, not mutable names. Lists take YAML arrays or comma-separated IDs.
The platform reader accepts the following [Hermes Discord settings](https://hermesagent.com/docs/user-guide/messaging/discord).
An explicit YAML flag wins over its inherited `DISCORD_<UPPERCASE_NAME>` value.
For a non-default credential use `token: ${MY_DISCORD_TOKEN}`, not its value.

| Key | Default | Effect |
| --- | --- | --- |
| `allowed_roles` | empty | Any matching server role can grant access in that guild, in addition to user IDs. The everyone role is excluded. |
| `dm_role_auth_guild` | empty | With roles enabled, check DM senders against this one trusted server. Failed lookups grant nothing. |
| `require_mention` | true | Server messages require a bot mention or a reply to the bot. |
| `thread_require_mention` | false | Set true to apply the same mention rule in threads the bot joined or started. |
| `free_response_channels` | empty | Respond without a mention here, including in child threads. |
| `ignored_channels` | empty | Skip these channels or threads even on mention. This takes priority over free response. |
| `ignore_no_mention` | true | Skip messages aimed at other users outside free channels and joined threads. Messages aimed only at other bots are ignored. |
| `auto_thread` | true | Start a public thread on an admitted top-level text message. Replies and DMs stay in place. Fall back inline if creation fails. |
| `free_response_auto_thread` | false | Also thread free-response messages. |
| `no_thread_channels` | empty | Keep replies inline in the listed channels. |
| `reply_to_mode` | first | `off`, `first` or `all` message chunks use a reply reference. New thread replies never refer across channels. |
| `reactions` | true | Show 👀 while processing, then ✅ or ❌ on the original message. |
| `typing_indicator` | true | Share one typing signal per destination until first output, cancellation or completion. |
| `history_backfill`, `history_backfill_limit` | true, 50 | Read at most 0–100 recent messages before a mention, reply or thread turn. Stop at the last bot response. |
| `allow_bots` | none | `none`, `mentions` or `all` for bots and webhooks. Sender and room policy still applies; at most 20 inputs per channel per five minutes. |
| `bots_require_inline_mention` | true | Require a literal bot tag even for bot replies. Turn off only for trusted relays. |
| `allow_mentions` | users and replied_user only | Controls outbound pings. Set any of `users`, `replied_user`, `everyone`, `roles`; environment keys are `DISCORD_ALLOW_MENTION_USERS`, etc. |

Persephone also accepts `guilds` (restrict by server ID) and `message_content` (default
true; turning it off limits what Discord sends). The old JSON profiles retain their
previous defaults, including no added message-content intent, pings or auto-threading.

The personal bot accepts text commands and ephemeral native slash commands.
`command_sync_policy` / `DISCORD_COMMAND_SYNC_POLICY` defaults to `safe`: at
startup, create missing global commands and edit only changed commands with the
Persephone description prefix. Use a dedicated application with the
`applications.commands` scope. `bulk` replaces that dedicated command set but
refuses an application containing unrelated commands. `off` neither registers
nor handles interactions; ordinary text commands still work. It does not
delete previously registered commands. History is bounded to this sender's earlier text in the same conversation,
not a replay of untrusted users' posts. Reconnecting does not dispatch offline messages
as new work. Voice, file downloads, missed-message replay and Hermes
approval views are not enabled by this adapter.
