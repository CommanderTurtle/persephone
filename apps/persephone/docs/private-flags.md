# Personal chat settings: Slack, Signal and BlueBubbles

Use any of these entries in `config.yaml`. Keep secrets in the named environment
variables, not the YAML. Replace the example user IDs first. Keys under
`extra` can also be written directly under that platform, but not in both places.
For existing `profiles[].transport.options` installations, [the original JSON
setup](../PRIVATE.md) retains its existing routing and polling defaults.

```yaml
platforms:
  slack:
    allowed_users: [U0123]
    allowed_channels: [C0123]
    extra:
      strict_mention: true
      rich_blocks: true
  signal:
    allowed_users: ["+15555550112"]
    extra:
      account: "+15555550111"
      http_url: http://127.0.0.1:8080
      group_allowed_users: [group-id]
      require_mention: true
  bluebubbles:
    allowed_users: [person@example.org]
    extra:
      server_url: http://127.0.0.1:1234
      require_mention: true
      mention_patterns: ['\bpersephone\b']
```

The following flags apply **after** the gateway's user and room policy; allowing
a free-response channel never exempts anyone from that policy. Platform-specific
transport flags also accept uppercase, prefixed environment variables (e.g.
`SLACK_REPLY_IN_THREAD=false`, `SIGNAL_GROUP_ALLOWED_USERS=id1,id2`,
`BLUEBUBBLES_WEBHOOK_PORT=8645`). A non-empty environment override wins. Use a
list in YAML or comma-separated values / a JSON array in the environment.
Mention patterns are administrator-authored case-insensitive JavaScript regexes;
use simple, bounded expressions and single quotes in YAML.

## Slack

Use [Socket Mode](https://hermesagent.com/docs/user-guide/messaging/slack) with
`SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN`. Subscribe to the corresponding
`message.*` and `app_mention` events. DMs work without a mention. Register
`/hermes` or individual commands in Slack, or use a known text shortcut such
as `!status` after addressing the bot. Native channel slash replies use
`chat.postEphemeral` only. They target the supplied thread when present;
otherwise type a command as a text reply in that thread. Free-form channel
`/hermes` questions run as `/btw`; commands like `/queue` and `/title`
still affect the shared session. Use `dm_top_level_threads_as_sessions: false` if
top-level DM commands and messages should share a conversation.

| Key | Default | Behavior |
| --- | --- | --- |
| `require_mention`, `mention_patterns` | true, [] | Require a real mention or a matching alias in channels. |
| `free_response_channels`, `require_mention_channels`, `ignored_channels` | [] | Ignore beats require; require beats free response. |
| `strict_mention`, `thread_require_mention` | false | Suppress automatic follow-ups, or require a mention in every thread including free-response rooms. |
| `ignore_other_user_mentions`, `disable_dms` | false | Skip messages addressed to another user, or disable DMs. |
| `thread_followup_silence` | false | Permit a silent result on an unaddressed channel-thread follow-up. |
| `allow_bots`, `api_human_users` | none, [] | Bot posts: `none`, `mentions`, `all`. Explicit human user-token exceptions use user IDs. Avoid reciprocal bot loops. |
| `reply_in_thread`, `dm_top_level_threads_as_sessions` | true | Create channel threads and separate top-level DM sessions. Existing thread replies stay in their thread. |
| `reply_to_mode`, `reply_broadcast` | first, false | `first` and `all` keep every chunk in the same thread. `off` skips creating a new thread. Broadcast only the first channel chunk when opted in. |
| `reactions`, `reaction_triggers` | true, disabled | Progress reactions for mentions/DMs. Subscribe to `reaction_added` / `reaction_removed`; true accepts all emoji on bot posts, a list permits specific names on any post. |
| `typing_indicator`, `typing_status_text` | true, is thinking... | Working status with `assistant:write`. |
| `assistant_thread_titles`, `suggested_prompts` | true, [] | On the first admitted DM message set a title and up to four `{title, message}` suggestions; also accepts `{title, prompts}`. |
| `unfurl_links`, `unfurl_media` | Slack default | Set either to false to suppress previews. |
| `rich_blocks` | false | Block Kit headings, dividers, lists, code and one table, also plain text for notifications. |

The last 2,048 replied-to threads can wake on follow-ups in this process. No
workspace history scan is required. Reaction routing stays in the source chat.
Native task cards require live tool progress, not merely the final OMP response;
these, feedback buttons, cross-channel reaction handoffs and cron scheduling
aren't enabled by the bridge. A home destination takes a channel ID and an
optional thread timestamp.

## Signal

Run [signal-cli](https://hermesagent.com/docs/user-guide/messaging/signal) in
HTTP daemon mode. Set `SIGNAL_ACCOUNT` and `SIGNAL_HTTP_URL` or use the YAML
keys above. The default URL is `http://127.0.0.1:8080`. Authorize E.164 numbers or
Signal UUIDs. Groups are off until listed in `group_allowed_users`; `"*"`
enables every group for authorized senders. `require_mention` defaults to
false and recognizes the account's number or a native mention. Set
`account_uuid` or `SIGNAL_ACCOUNT_UUID` for UUID-only mentions. `ignore_stories`,
`typing_indicator` and `reactions` default to true. Note to Self is supported;
recent outbound timestamps are retained in memory to suppress sync echoes.
Use an E.164 number, UUID or `group:<groupId>` for home delivery.

## BlueBubbles

Use [BlueBubbles Server](https://hermesagent.com/docs/user-guide/messaging/bluebubbles)
with `BLUEBUBBLES_PASSWORD` and `BLUEBUBBLES_SERVER_URL` (default
`http://127.0.0.1:1234`). On the same machine, the authenticated webhook
registers automatically. `webhook_host` is loopback only (default `127.0.0.1`),
`webhook_port` is 8645 and `webhook_path` is `/bluebubbles-webhook`. The
callback has a password in its query string; never log or share the URL.
For a remote Mac, use an HTTPS origin. Remote delivery uses polling so no
incoming port needs exposing. To poll locally, set `inbound: poll`;
`poll_ms` defaults to 3000.

`require_mention` defaults to false. When enabled, group messages must match
`mention_patterns` (Hermes / Hermes Agent by default). `send_read_receipts`
and `typing_indicator` default to true and require a connected Private API
helper. Home delivery takes an exact iMessage chat GUID or a matching direct
phone/email address in the first 100 chats; never a group-membership guess.
Replies use plain paragraphs and keep Markdown link targets as bare URLs.

Signal and BlueBubbles accept `reply_to_mode: first` (default), `all` or
`off` for quotes. BlueBubbles quotes need the Private API. All three transports
handle **text**; media downloads, transcription and attachment processing do
not follow from granting access to messages.
