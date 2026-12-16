# Teams messaging flags

Use the [single-tenant bot and dedicated HTTPS ingress](../TEAMS.md#setup).
Export `TEAMS_CLIENT_ID`, `TEAMS_TENANT_ID`, `TEAMS_CLIENT_SECRET` and
`TEAMS_ALLOWED_USERS` (comma-separated Entra object IDs) in the gateway's
environment. With the bot installed, a personal profile can be this small:

```yaml
platforms:
  teams:
    enabled: true
    require_mention: true
    extra:
      port: 3978
```

Run `bun run persephone doctor teams`, then `bun run persephone serve teams`.
Check `curl http://127.0.0.1:3978/health` locally. Only forward POST requests
to `/api/messages`, never the health check or the collaboration gateway.

| Setting | Environment | Behavior |
| --- | --- | --- |
| `client_id`, `tenant_id` | `TEAMS_CLIENT_ID`, `TEAMS_TENANT_ID` | Required UUIDs. |
| `client_secret` | `TEAMS_CLIENT_SECRET` | Omit to use the environment default. Use `"${MY_SECRET}"` for a different variable; no inline secrets. |
| `host`, `port` | `TEAMS_HOST`, `TEAMS_PORT` | Default `127.0.0.1:3978`; loopback only. |
| `allowed_users`, `allow_all_users` | `TEAMS_ALLOWED_USERS`, `TEAMS_ALLOW_ALL_USERS` | Prefer explicit IDs. Do not enable broad access to a host-capable agent. |
| `allowed_channels` | `TEAMS_ALLOWED_CHANNELS` | Optional exact group or channel IDs, case-sensitive. This does not grant users access. |
| `require_mention` | `TEAMS_REQUIRE_MENTION` | Defaults to false for this YAML block. A nonempty environment value overrides YAML. |
| `typing_indicator` | `TEAMS_TYPING_INDICATOR` | Optional. Send a best-effort typing activity after admission, using the validated incoming conversation. |
| `reply_to_mode` | — | `first` (default), `all` or `off` for threaded chunks. Group chats rejecting a threaded send with HTTP 400 get one flat attempt. |
| `home_channel` | `TEAMS_HOME_CHANNEL` | Optional fixed Bot Framework conversation ID for CLI delivery. No automatic scheduler. |
| `service_url` | `TEAMS_SERVICE_URL` | Home delivery only; defaults to `https://smba.trafficmanager.net/teams/`. Replies always follow the validated inbound service URL. |

As in [Hermes Teams](https://hermesagent.com/docs/user-guide/messaging/teams),
a bot with resource-specific read consent may receive all group messages. Keep
`require_mention: true` to answer only authenticated mentions and replies to the
bot's last 500 tracked group messages in the same room and thread. Typed markup
alone is not a mention. DMs still require sender authorization. YAML platform
replies use Teams Markdown; older explicit `profiles` retain plain text, strict
mentions and the `PERSEPHONE_TEAMS_CLIENT_SECRET` default.

This is a text connector, not the Hermes meeting-pipeline plugin. There is no
Graph subscription, attachment retrieval or approval-card execution.
