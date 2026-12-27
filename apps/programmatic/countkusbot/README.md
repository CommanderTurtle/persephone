# Countku for Discord

A standalone, local SQLite counting game. No model, OMP session or other bot
is required. The Discord adapter uses the original Countku v8 word-math and
syllable engine unchanged. [AGPL-3.0-only](../../../LICENSE).

Give a dedicated Discord bot Message Content Intent and the `bot` and
`applications.commands` scopes. Grant View Channel, Send Messages, Read Message
History, Add Reactions and Use Application Commands in the game channels.

Copy [countku-example.yaml](../../../docs/yamls/countku-example.yaml) to a private directory as `countku.yml` and set
`COUNTKU_DISCORD_TOKEN` in the service environment. From the repository root:

```sh
bun run persephone --config /path/to/countku.yml plan
bun run persephone --config /path/to/countku.yml serve
```

`token_env` names a variable, never the token. By default the bot registers
its slash commands on startup: three, or four with `role_enabled: true`. Set
`guild_id` to a quoted server ID for single-server registration and play, or
`register_commands: false` to reuse existing commands. `database` resolves
relative to the YAML file. `channels` narrows the instance to named channel
IDs: outside them nothing counts, reacts or takes a slash command, so the
game's footprint is a YAML line rather than a stack of channel overwrites.
`admin_user_id` names the member who owns the instance, who may configure it
without Manage Server, and `grief_suspension_minutes` sets how long a
moderator's ❌ suspends a designated griefer's protection.

## Play

With Manage Server, use `/countku setup` to start at zero in the current
channel or choose `channel`. Set `alternate-users:false` for solo play.
The first two posts, by different players by default, could be:

```text
The sine of zero / minus three point zero plus / one plus one plus two
Two minus three point / zero zero zero plus / one plus one plus one
```

The full post must be 5-7-5 English word-math for the next integer. A digit,
wrong value, failed verse, conflicting spelling or repeated turn resets the
chain and its variant locks. `/countku status`, `reset` and `disable` inspect,
restart and stop a channel. The other Manage Server commands preserve progress:

- `/chat enabled:true` ignores short chat with fewer than twelve spaces and no
  standalone digits or word-math values. Use `false` to restore strict mode.
- `/griefer users:@Alice @Bob` protects the run from those players' mistakes.
  Use mentions or IDs separated by spaces or commas and `enabled:false` to
  remove players. Manage Messages or Manage Server can react ❌ to a protection
  reply once to reset the chain and suspend that player's protection for
  `grief_suspension_minutes`, 15 by default.
- With `role_enabled: true` and a `role_id`, one correct count puts that guild
  role on the player, and the drop pass takes it off anyone who has not counted
  within `role_window_hours`. `/trophy` gives the rank up at once and needs no
  server permission; `admin_user_id` lets exactly that one member name `user:`
  and give up someone else's rank instead. A role the bot cannot reach is logged
  and never costs a player their ✅: it needs Manage Roles on a role positioned
  above the rank, and the rank itself must be an ordinary role, never a managed
  bot role. Switching `role_enabled` back to false never strips ranks people
  already hold -- the timer stops with it -- and unregisters `/trophy`. The rank
  is quiet by construction: a correct count prints nothing beyond its ✅, and
  `/trophy` answers in a line only its reader can see.

## Continue an existing run

Stop the old bot first. Back up its SQLite database, including any WAL files.
Point `database` to the existing `countku-discord.sqlite` or a consistent SQLite
backup. The first open adds missing chat and suspension columns in place, and
creates `countku_roles` for the rank. Counts, locks, player IDs and moderator
overrides survive restarts; rank windows resume from their stored timestamps,
and the first drop pass clears whatever ran out while the bot was stopped. Use
`/countku status` to verify; running `setup` again resets progress.
