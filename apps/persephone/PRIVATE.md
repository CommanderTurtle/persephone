# Personal messaging: Slack, Signal and BlueBubbles

Each example is one entry in `profiles`. Replace the sample IDs and set `cwd` to an
existing absolute path on the Persephone host. Start with `access: "chat"`. These
text-only connectors initiate outbound connections and need no public webhook.
They do not use OMP Session Gateway endpoints or tokens.

- `allow` is required and contains exact sender IDs. With `direct: true` an allowed
  sender can use DMs; `rooms` only applies to groups. Use `direct: false` for groups
  only. A group request needs **all three**: allowed sender, allowed room and mention.
  All room members can see replies, including people outside `allow`.
- Keep secrets in the Persephone process environment, not in JSON, shell history,
  `modelEnv`, diagnostics or prompts. The examples show default environment variable
  names. Use one dedicated account or app per connector. The connector can receive
  events for other conversations before filtering. The selected model receives
  accepted text in plaintext; never send OMP View or Control links.
- For Signal and BlueBubbles use a bare origin, without credentials, paths or
  query parameters. Plain HTTP requires literal loopback (`127.0.0.1` or `[::1]`).
  For a separate machine, use a private, trusted HTTPS endpoint with a valid
  certificate, restricted to this client. Do not publish a messaging bridge publicly.

## Slack

Create a Slack app for one workspace. Enable [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)
and create an app-level token with `connections:write`. Set `SLACK_APP_TOKEN` to that
token and `SLACK_BOT_TOKEN` to the bot token from the installed app. Grant the bot
`chat:write` and `im:history`; subscribe to bot event `message.im`. Enable the App Home
Messages tab and allow users to send messages. To opt into channels add
`app_mentions:read`, subscribe to [`app_mention`](https://docs.slack.dev/reference/events/app_mention/),
reinstall the app after changing scopes and invite it to those channels.

```json
{
  "id": "slack-personal",
  "kind": "personal",
  "cwd": "/srv/persephone/slack",
  "access": "chat",
  "allow": ["YOUR_SLACK_USER_ID"],
  "direct": true,
  "rooms": ["C0123456789"],
  "transport": {
    "type": "slack",
    "options": { "appTokenEnv": "SLACK_APP_TOKEN", "botTokenEnv": "SLACK_BOT_TOKEN" }
  }
}
```

Use member IDs and channel IDs, not display names. Mention the bot using Slack's
mention picker in channels. Replies stay in the originating channel or existing
thread. Events from other workspaces, bot messages and edits are ignored.

## Signal

Use a dedicated [signal-cli HTTP daemon](https://github.com/AsamK/signal-cli/blob/master/man/signal-cli-jsonrpc.5.adoc)
with a registered or linked account. For example, run
`signal-cli daemon --http 127.0.0.1:8080` under that account's OS user. This API
can read and send as the account; isolate it from untrusted users. The connector
does not register, link, launch or manage the daemon.

```json
{
  "id": "signal-personal",
  "kind": "personal",
  "cwd": "/srv/persephone/signal",
  "access": "chat",
  "allow": ["+15555550112"],
  "direct": true,
  "rooms": [],
  "transport": {
    "type": "signal",
    "options": {
      "url": "http://127.0.0.1:8080",
      "account": "+15555550111",
      "mention": "@persephone"
    }
  }
}
```

`account` is the **receiving** account in E.164 format. Allow the other person's
E.164 number, or their exact `sourceUuid` if their number is hidden. To use a group,
add its raw base64 `groupId` from `listGroups` to `rooms`, without a prefix. Start
the request with the literal, case-sensitive mention followed by whitespace, e.g.
`@persephone summarize this`. The client reads SSE and resumes with the last event ID
when available. It sends replies via JSON-RPC. Sync messages and edits are ignored.

## BlueBubbles (iMessage)

Run an updated [BlueBubbles Server](https://docs.bluebubbles.app/server/developer-guides/rest-api-and-webhooks)
on a Mac with Messages configured and the required permissions. Set
`BLUEBUBBLES_PASSWORD` to a unique server password. The REST API requires the
password in a query parameter. Disable URL logging and tracing on the server and
any proxy. No incoming webhook or Private API is needed.

```json
{
  "id": "imessage-personal",
  "kind": "personal",
  "cwd": "/srv/persephone/imessage",
  "access": "chat",
  "allow": ["+15555550112"],
  "direct": true,
  "rooms": [],
  "transport": {
    "type": "bluebubbles",
    "options": {
      "url": "http://127.0.0.1:1234",
      "passwordEnv": "BLUEBUBBLES_PASSWORD",
      "pollMs": 3000,
      "mention": "@persephone"
    }
  }
}
```

Allow the exact iMessage handle address (phone number or email). Group rooms use
the exact chat GUID, e.g. `iMessage;+;chat123`, and the same literal mention rule
as Signal. Only unambiguous iMessage text is accepted. SMS, outgoing messages,
tapbacks, and DMs where the chat address differs from the sender are skipped.
Replies use the existing chat GUID via the AppleScript send method. Confirm how
Messages handles fallback delivery before sending sensitive content.

Polling starts at launch, with no history replay. The interval is 1,000–60,000 ms.
Keep both clocks synchronized: messages synced more than a minute late may be missed.

## Check the connection

Start with a harmless DM from the allowlisted account. Verify a different sender
gets no response, then test allowed and unmentioned group requests separately.
Read connections retry with backoff; an uncertain send isn't automatically repeated.
From the repository root, `bun test apps/persephone/test/private.test.ts` exercises
the protocol paths with synthetic credentials and local fixtures. It does not
verify live delivery or provider permissions.
