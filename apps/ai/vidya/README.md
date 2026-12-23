# Vidya

A manual HyperFrames request queue. Copy [vidya-example.yaml](../../../docs/yamls/vidya-example.yaml) to a private
location, replace the IDs, set the named bot token in the environment, and allow
DMs from the server. Use a dedicated Discord application with bot and application
commands, View Channel, Send Messages, and Attach Files (Send Messages in Threads
if needed).

```sh
bun run persephone --config /path/to/vidya.yml plan
bun run persephone --config /path/to/vidya.yml serve
```

- `/vidya prompt:…` opens a private draft. **Suggest** is optional. **Use suggestion**
  replaces the current wording for another preview. **Confirm prompt** queues
  exactly the displayed text. Long previews are attached as text files.
- `suggest_text:` is the whole instruction set **Suggest** hands the prompt enhancer, used exactly
  as written — required whenever `advisor:` is configured and refused without one, since no wording
  is built into the app. The draft's own text always arrives after it as the turn.
- `/append prompt:…`, `/cancel` and `/status` use your draft or request in that channel.
  Appending to a confirmed request updates the owner's copy, not its queue position.
  ETA uses queue position and `eta_minutes` per video, not a rendering prediction.
  Each user may confirm once per rolling seven days, including cancellations.
- Only the owner gets the full prompt by DM. If DMs fail, the queue persists and
  notification retries. Use `/queue` and `/queue id:…` in an enabled channel.
  Produce the video separately, then `/send request:ID.revision video:<attachment>`.
  Only the latest revision can be sent. The bot posts the upload and mentions
  the requester in the original channel. Discord's upload limit still applies.
- If the connection breaks during delivery, check the destination before using
  `/resolve request:ID.revision delivered:true` (or `false` to return it to the queue).
  This avoids automatically posting a second copy.

The optional `advisor` refers to a nearby Persephone YAML file and a gated
`discord-public` profile in it. Remove that block for a fully manual queue.
Serving and submitting never require the advisor to be online. A suggestion
uses the same persona, gate and OMP model without tools, sessions, or public
recall. No HyperFrames process is launched by Vidya.

Keep `state_dir` private (default `~/.local/state/persephone/vidya`). The local
queue clears the prompt on cancellation or delivery. Owner DMs remain in Discord.
[AGPL-3.0-only](../../../LICENSE).
