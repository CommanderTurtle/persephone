# Wish upon a star

Use [wish-example.yaml](../../../docs/yamls/wish-example.yaml) with your own saved workflow JSON, your own
[two dedicated service panes](supervisor/README.md) and your own ComfyUI. Use a
separate Discord application with bot and application commands, View Channel,
Send Messages and Attach Files (and Send Messages in Threads if applicable).

```sh
bun run persephone --config /path/to/wish.yml plan
bun run persephone --config /path/to/wish.yml doctor
bun run persephone --config /path/to/wish.yml serve
```

**One wish at a time.** `/wish prompt:…` takes the wording; a workflow that binds
`input` takes its image through the `image:` attachment option, or an earlier `@tag`
in the same room typed into the wording or given in its `tag:` option. Those are the only
two kinds the app knows: a workflow that binds `input` is **img2img**, one that binds none
is **text2img**. It never assumes what a graph *is*. Which workflow gets a wish is one decisive
answer from the router, reading the wisher's own wording against the operator's one `categories`
taxonomy, and each workflow's `success` keygroup is what turns that answer into a tool. `upscale`,
`remaster`, `outpaint` or anything else is a name in your file: an img2img workflow is img2img
because it binds `input`, whatever it is for, and a mismatch between an attached image and the
workflow chosen is refused before a single question is asked. A slash command
carries only the values of its own options, so replying to a wish's post does not name
that wish as the target — the post prints the `@tag` to copy. The selected
`discord-public` profile's allowed users, guilds, rooms, JEV gate, tone, persona and
model apply: the advisor runs that public turn locally, without logging in as the
profile's bot, granting it tools, or filing a draft in its archive. It keeps its own
timeout and rate ledger. The gate sees the wording, never the image, and a category
nudge is a private reply, never permission to render.

The first `/wish` answers with the routing decision and, where the workflow's own `suggest:` is on,
improved wording from the prompt enhancer — one turn through the lateral `discord-public` profile,
with no tools at all, because rewriting needs the wording in front of it and not a browser. That
first dialog carries two blocks: what the wisher sent, and the rewrite, with the instruction to send
it again underneath. A rewrite too long to share one message with the original gets a message of its
own rather than being cut off the end of the first. Send `/wish` again with the wording you have
settled on — that re-send is the checkpoint, and the checkpoint has three buttons beside it: **Keep
mine** renders the wording exactly as sent, **Use suggestion** adopts the rewrite whole, and
**Rewrite it** opens a field for a fresh version. `/wish <words>` stays the fourth way, for a wisher
who would rather type than press; before, the only door out of that dialog was retyping the whole
wish, which is the half of this flow people give up on. `suggest:` is one boolean per workflow, whatever its
kind: a text2img graph usually wants it, an img2img edit may want it too, and an img2img graph that
needs only a few words to drive it — an upscale, say — usually does not. With it off, the first pass is
already the checkpoint: gate, type gate, and the menu of its own questions, with the image
that workflow was handed shown beside them. `suggest_text:` is the whole instruction set behind the
enhancer, written once for the file rather than once per workflow, and used exactly as written: there
is no built-in wording to fall back on, so a file with any workflow offering help has to carry it.
The wisher's own wording always arrives after it as the turn, so the text can end at the line
announcing that prompt.
Only then does the app ask its questions, one at
a time: choice buttons, a row of freshly rolled seeds with **Default** and **Roll
again**, or a modal for a typed answer that leaves the graph's own value in charge when
left blank — and while a typed question is the open one, `/wish <words>` *is* that
answer, for a wisher who would rather type than reach for a button. An empty field means the graph's
own value, and the modal is told so again when it comes back empty, because "optional" on a button is
not the same sentence as "your wish will still render". A question only asked
after someone opted in is skipped when they did not.
`/append` adds to the wording, `/status` re-shows the open question, `/limits` says where you
stand (and, for a configured admin, clears somebody else's), `/cancel` gives
up. **Done** queues the wish and announces it immediately; only wording appended after
the gate read it is gated again. A wish that is confirmed is set in stone:
retries re-run that same request, up to the configured attempts, and the same person
cannot start another while it retries.

Each route has its own rolling seven-day allowance; `rate` adds a per-person window on
top. Nothing is refused for the machine being busy: the wish is already in, and the
first deferred attempt says so once, to the person who pressed — `busy` when Basalt is
decoding somebody else's request, retried after `retry_seconds`, or `busy_starting` when
Basalt is still reloading after the last render, retried after the shorter
`starting_retry_seconds`. The retries after that first one are silent, and the result is
posted when it lands. Failed renders release the slot. Interrupted work is repaired,
never replayed blind.

**Local contract.** Paths for `comfy_dir`, `state_dir` and the advisor config resolve
from the YAML directory. A `workflow` path resolves from `comfy_dir` unless absolute —
an absolute path is the place to keep graphs that are yours and not the repo's. What
that file has to be is settled once, not per wish: it is the **API format** export
ComfyUI writes for your workflow (Menu → Export → Save (API Format)), because that is
the form `/prompt` accepts. A wish replaces the values your `fields:` name and posts the
result, so the nodes, the connections and the body of every script node stay exactly as
your server exported them — nothing is added, removed or re-expressed. An editor
document is refused by name instead of being converted by somebody else's idea of the
editor, and `bun apps/ai/wish-upon-a-star/export.ts <saved>.json <api>.json` writes the
export from a started ComfyUI if you would rather have a command than a menu. `/object_info`
is then asked one question — has that server loaded every class the graph names — and no
value read there is ever copied into a graph. No CLI sender, no subprocess, no re-saving
of your file; `comfy_url` stays loopback only. What is kept afterwards is the delivered
image and its untouched clone, shelved under the request id beside the row that records
them and the name the graph exported them under.

- **Where the result lands is yours to decide.** `output` is the catch directory your own last node
  writes into and `pair` the directory holding the untouched image of the same name, both resolved
  from `comfy_dir`, and both a fact about the file rather than about a workflow: one shelf watches one
  pair of directories whatever produced the wish. Only what appears there *after the wish is
  submitted* is claimed — no filename convention, no "newest file in the folder" — and the file is
  taken once its metadata stops moving. Exactly one fresh file is the delivery; two of them, or a name
  that isn't this wish's, fails the wish saying which file, because that is a graph writing somewhere
  else or somebody else's run. `webp_plugin: true` says your last step clones the exported copy into an
  untouched image under the same name; with `pair` set that clone is collected by name from the second
  directory, and with `pair` left out both names land side by side in `output`, which is the one case
  where the posted extension is what tells them apart. With the flag off the exported file is the whole
  picture and `pair` has to go as well.
  Nothing inside ComfyUI's tree is moved, renamed or removed: the graph's step wrote those files and
  curating them stays your business — a growing `output/8k` is your disk, not a correctness problem.
  Correctness is the freshness rule: the delivery copy is one of the files that appeared *after this
  wish was submitted*, and the untouched clone is matched by name among the files that appeared there
  too, so an earlier run's lookalike under the same name is neither picked up nor a failure. Two fresh
  names that both look like the delivery copy, or a fresh name that belongs to neither, still fails the
  wish with the offending file named. The shelf holds the copies under the request id — the only place
  this app curates — and an `@tag` of a published wish names the untouched copy, which is why an
  img2img workflow pointed at a wish that was itself posted starts from the original pixels, not from
  the webp that was hung on the wall. A run whose ComfyUI history answers with nothing new in the catch directory fails
  at once with the reason naming the step that exported no delivery copy: a wish that can never land
  says so rather than holding the GPU to its deadline and posting nothing.
  Every wish is written to `wishes.sqlite` beside the copies the moment it is handed to ComfyUI, before
  a single token is spent: the request id, who wished, the wording and every answer pressed with it,
  the name the graph exported under, where each copy went, and the status with the reason when a render
  gives up. A shelf written before a column existed keeps its rows and gains the column, so upgrading
  never asks anybody to throw away published wishes; WAL leaves a `-wal` and a `-shm` beside it. The
  ledger is the record of what was posted, not the thing an img2img workflow reads — an `@tag` still resolves
  against the shelf's own files.
- **Fields.** Either `{from, node, field}` — an input on a node of the exported document,
  by id — or `{from, path}` walking the same document from the node id:
  `["4496", "inputs", "value"]`. ComfyUI expands subgraph instances with ids a number
  cannot name (`"4507:1933"`), so those are reached by `path`. Every destination must
  already exist, so a renamed input fails instead of quietly growing a new one: the
  exported graph *is* the graph, and only the values you named are replaced. Bind
  `prompt`, `input`, `tag` (the request id) or an answered step. Never bind an answer to
  an executable, a script body's argv, a URL or a destination path.
- **Steps.** `choice` maps a pressed label to a real JSON string, number or boolean; `seed`
  offers rolled integers plus the graph's own seed and writes an integer; `text` takes a
  typed answer through a modal, or nothing when left blank. `default` names a choice label.
  `when: {step, is}` asks a step only after an earlier one answered a given way: state `is`
  as the label or the mapped value and it is resolved to the label at load, so a condition
  that could never match fails at startup instead of silently never asking. A question that
  is never answered leaves the graph's value in charge, and answering the question a branch
  depends on forgets whatever was answered inside that branch.
  A text step's `button` is the press that opens the field while the question itself is read in the
  message body, where Discord's 80-character button cap is nobody's problem: a long question stays
  long, and the app names the other door — a second `/wish` carrying the text — beside the button and
  repeats the reminder when the modal comes back empty. A `choice` step is how a switch the graph
  already holds gets exposed, such as a configuration int with four values: name the labels, map them
  to the numbers, and make `default` the number the exported graph ships with.
- **The categories are yours.** One `categories` block at the top of the file lists every way
  somebody might ask — twelve, three, as many as you like — and each workflow names its own
  `success` keygroup: the ids from that block that mean "this tool". The whole taxonomy is offered
  as one category question and the best match wins, then the winning id goes to the first workflow
  whose keygroup lists it. An id two keygroups both name goes to whichever workflow was declared
  first, a keygroup name that matches no category simply never wins, and a winning category no
  keygroup claims answers with nothing — there is no floor, and nothing here is cross-checked. With
  one workflow nothing is chosen and none of it is read.
- **The words it says out loud are yours.** Each workflow speaks three times in the room: `start` the
  moment the wish is accepted and queued, `end` with the rendered picture, `fail` when the render gives
  up. Each string is the whole line that follows the mention of the person who wished, so that mention
  — and the `@tag` appended to `end` and `fail`, because a tag is how a later img2img wish names this
  one back — is the only built-in wording. `end` therefore conventionally opens with `'s`, and a
  workflow says what it is doing — a generation is announced one way and whatever the second tool is
  announced another — because that is what a room hears all day.
  The reason a render gave up is never in the room: it names nodes and directories, so it goes to the
  service panes and to `/status`, and the ledger row keeps it.
- **`admins` is who may zero somebody's usage.** `/limits` is everybody's own standing: how many wishes
  they have had in the window and in the week. `/limits @someone` — a mention, a username or a bare id
  — is answered only for an entry on that list, and it moves the line the counters count from rather
  than deleting anything: that person reads zero at once, while every wish they made, every tag they
  can still point at and every file the shelf kept stay exactly where they are. A mistap costs nothing.

The private shelf defaults to `~/.local/state/persephone/persephone-wish-shelf`. Published
images and their channel-scoped `@tags` survive restarts. Private uploads are discarded after
delivery, cancellation or failure. Week-old drafts and their uploads expire at startup or when
the next draft is created. A restart repairs a half-finished handoff and fails an interrupted
render rather than replaying generation blind. The GPU handoff lock is machine-wide: a second
bot id pointing at the same ComfyUI and Basalt waits its turn instead of interrupting, and a
messaging profile running on the same box can ask that same lock before it answers anybody —
see `renderBusy` in [the connector](../../persephone/README.md#discord-public).

[AGPL-3.0-only](../../../LICENSE).
