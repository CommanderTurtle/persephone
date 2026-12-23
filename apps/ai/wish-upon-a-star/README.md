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
is **text2img**. It never assumes a graph is a generation, an upscale or an edit — the
operator's one `categories` taxonomy and each workflow's `success` keygroup say what a workflow is
for, and a mismatch between an attached image and the workflow chosen is refused before a single
question is asked. A slash command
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
settled on; that re-send is the checkpoint. `suggest:` is one boolean per workflow, whatever its
kind: a text2img graph usually wants it, an img2img edit may want it too, and an img2img upscale that
needs only a few words to drive the graph usually does not. With it off, the first pass is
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
answer, for a wisher who would rather type than reach for a button. A question only asked
after someone opted in is skipped when they did not.
`/append` adds to the wording, `/status` re-shows the open question, `/cancel` gives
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

- **Where the result lands is yours to decide.** `output` is the catch directory your own
  last node writes into: only what appears there after submission is claimed, no filename
  convention, no "newest file in the folder". The file is taken once its metadata stops
  moving, copied into the shelf, posted, and then removed from the catch directory, so the
  shelf is the only lasting copy. `pair` optionally names the directory holding the
  untouched image of the same name; it is shelved beside the delivery copy and is what an
  `@tag` of that wish hands to whichever workflow takes an image. Once the wish has been
  posted that copy leaves the directory too, so every catch directory this workflow uses is
  empty again for the next run. Nothing else in them is renamed or removed, whatever else you
  keep there — a file that turns up belonging to neither the posted wish nor its clone is
  refused out loud rather than quietly left behind.
  `webp_plugin: true` says your graph clones the posted webp into an untouched image under the
  same name; with it on, `pair` is optional, because the clone may sit beside the file that gets
  posted — one catch directory is then the whole setup. With it off, the exported file is the
  only image and no workflow may name a `pair`. Every posted wish is also recorded in
  `wishes.sqlite` beside the copies: the request id, the name the graph exported under, and
  where each copy went, which is what keeps a wish addressable by name once its files are gone.
  The row is written after the post lands, so a database failure is reported and never costs a
  delivered wish; WAL leaves a `-wal` and a `-shm` beside it. An `@tag` is still resolved from
  the shelf's own files, with the database as the record of what was posted, not the thing an
  upscale reads.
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
- **The categories are yours.** One `categories` block at the top of the file lists every way
  somebody might ask — twelve, three, as many as you like — and each workflow names its own
  `success` keygroup: the ids from that block that mean "this tool". The whole taxonomy is offered
  as one category question and the best match wins, then the winning id goes to the first workflow
  whose keygroup lists it. An id two keygroups both name goes to whichever workflow was declared
  first, a keygroup name that matches no category simply never wins, and a winning category no
  keygroup claims answers with nothing — there is no floor, and nothing here is cross-checked. With
  one workflow nothing is chosen and none of it is read.

The private shelf defaults to `~/.local/state/persephone/persephone-wish-shelf`. Published
images and their channel-scoped `@tags` survive restarts. Private uploads are discarded after
delivery, cancellation or failure. Week-old drafts and their uploads expire at startup or when
the next draft is created. A restart repairs a half-finished handoff and fails an interrupted
render rather than replaying generation blind. The GPU handoff lock is machine-wide: a second
bot id pointing at the same ComfyUI and Basalt waits its turn instead of interrupting.

[AGPL-3.0-only](../../../LICENSE).
