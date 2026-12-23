# Haikusbot

Inspired by [Haikusbot](https://www.reddit.com/r/haikusbot/comments/ibsjyq/).
This standalone [AGPL-3.0-only](../../../LICENSE) Discord bot uses local English
pronunciation rules. It needs no model, dictionary download or OMP installation.

Copy [haikus-example.yaml](../../../docs/yamls/haikus-example.yaml) to a private `haikusbot.yml`. Replace the sample
channel with the exact quoted IDs of the guild channels or threads to watch.
Enable Message Content Intent on the Discord application's Bot page. Grant View
Channel, Read Message History and Send Messages (Send Messages in Threads for
threads). Supply the dedicated bot token through `HAIKUSBOT_TOKEN`, never in YAML.

From the repository root, with Bun dependencies installed:

```sh
bun run persephone --config haikusbot.yml plan
bun run persephone --config haikusbot.yml serve
```

Try sending **Winter moon at dusk. The kettle begins to sing and the cat stays still.**
The bot replies in place without pinging the author:

> Winter moon at dusk.<br>
> The kettle begins to sing<br>
> and the cat stays still.

Only whole messages that break at word boundaries into 5, 7 and 5 syllables
qualify. Spelling can mislead, especially names and regional pronunciations.
The bot skips DMs, bots, webhooks, links, code, mentions, numbers, emoji and
text over 512 characters. The per-channel cooldown defaults to 30 seconds;
set `cooldown_seconds: 0` to disable it. Commands bypass this cooldown.

- `haikusbot opt out` skips your future messages everywhere this bot listens.
- `haikusbot opt in` restores replies.
- Reply to your poem with `haikusbot delete` to remove the bot's copy only.

Only opted-out bot and author ID pairs persist, in
`~/.local/state/persephone/haikusbot/opt-outs.sqlite`. Set `state_dir` to use
another private directory (relative paths resolve beside the YAML). Keep it
outside version control and reuse it across restarts. No message log is stored.
