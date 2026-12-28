# Unserve MCP

A stdio MCP front end that lets a model run ComfyUI workflows through a Persephone wish
server that is **already running**. The server is up for the wish configuration anyway — the
panes, the queue, the router, the shelf. This adds one more wisher: a model that types the very
same `/wish` string a Discord user types, presses the same buttons in the same order, and gets
the picture out of the same shelf. Jev does the hard work of matching the wish; the model says
nothing but plain language.

Nothing is reimplemented here. The tools in [`core.ts`](core.ts) press exactly the functions the
Discord buttons press (`settleDraft`, `recordAnswer`, `confirmReady`, the same wish store — the
durable ledger — in the same shelf), so the flow can never drift from the app or the YAML. And
they press them **inside the wish server's own process**: the server hosts the tools over a unix
socket beside the shelf ([`host.ts`](host.ts)), and this stdio process only relays JSON lines to
that socket ([`server.ts`](server.ts)). The spine allows exactly one driving process per store,
and the relay keeps this front end on the server's side of that line — the same queue position,
the same advisor, the same claims, no second writer and nothing to drift.

## Running

1. Serve the wish app as usual (`persephone --config <wish.yml> serve`, or the supervisor's panes
   per [the app README](../README.md)). The server owns the render worker and the service panes;
   the MCP does not render.
2. Pass your wish YAML as `argv[2]` — the pointer and the pointed-at are the same thing. With no
   argument the server answers from the repo's own example file, and several wish files side by
   side is just several registrations.
3. Register the server with your MCP client, e.g. for OMP — absolute paths throughout, because an
   MCP daemon spawns without a login shell: neither `~` nor a PATH-resolved `bun` is promised
   there. (This is the shape live in `~/.omp/agent/mcp.json` on the box that runs the wish server.)

   ```json
   {
     "mcpServers": {
       "unserve": {
         "type": "stdio",
         "command": "<HOME>/.local/share/mise/installs/bun/latest/bin/bun",
         "args": [
           "<REPO>/apps/ai/wish-upon-a-star/mcp/server.ts",
           "<HOME>/.config/persephone/wish.yaml"
         ],
         "cwd": "<REPO>",
         "enabled": true,
         "timeout": 0
       }
     }
   }
   ```

The relay finds the socket at `<shelf>/unserve.sock` — the shelf is derived from the YAML exactly
the way the server derives it, so the YAML alone is enough to find a running server. While the
wish server is down the tools answer honestly ("start it") instead of pretending to be one. If
the advisor profile names senders (a public profile
with an `allow:` list is strict — exact ids only), add this front end's identity to it:
`wish_status`'s first line prints it — `Wishing as mcp:<hash>` — stable per machine + OS user +
wish directory (see [Identity](#identity)); a profile with no `allow:` list answers everyone already.

## Tools

| Tool | What it is |
|---|---|
| `wish` | Type `/wish <words>` — any length up to the app's own 24,000-character cap. Optional `image` (a local file path) or `tag` (one of the model's own finished wishes' `@id`) ride along, exactly like the slash command's options. While a typed question is the open one, calling `wish` with the answer as its words *is* that answer, as it is in a channel. |
| `wish_step` | Press the next option, verbatim: `keep`, `use`, `rewrite:<words>`, `pick:<step>:<index>`, `seed:<step>:<value>`, `default:<step>`, `roll:<step>`, `fill:<step>:<answer>`, `done` — or `cancel` at any step. Each result lists the options the Discord buttons would be showing. |
| `read_tutorial` | The bare-bones instruction set: three static sentences, then live from the wish YAML at call time — each workflow's name plus the Jev `criteria` definitions that route wishes to it, in the operator's own words. Nothing else, so nothing can duplicate or drift. |
| `wish_status` | Queue position, render state, usage windows, the `@id` tag, and — once sent — the literal file paths of everything the wish left on the shelf: the delivery copy and, where the workflow enables the webp plugin, its untouched sibling. Pass a wish code to follow a finished wish after it leaves the queue. |

## The order of operations

Identical to the bot's, by construction ([`index.ts`](../index.ts) exports the shared rules both
front ends use):

1. `wish` → the gate and the router read the wording (Jev); the workflow is chosen; an img2img
   mismatch is refused before anything is spent.
2. If the chosen workflow has `suggest:` on, the enhancer runs (the same no-tools OMP turn) and
   the checkpoint opens: `keep`, `use`, `rewrite:`, or a fresh `wish`. With it off, the questions
   open at once.
3. Each workflow question arrives in turn — choice buttons, freshly rolled seeds with
   `default`/`roll`, or a typed `fill` where an empty answer leaves the graph's own value in
   charge.
4. `done` → the rate window, gate (only for wording that changed) and output watches pass, and the
   wish joins the **same board at the same priority** as every channel user: one claim, one entry
   and one task in the durable ledger, behind whoever got there first — nobody gets pushed back
   because a model wished.
5. The running server's task driver renders it. `wish_status` reports `queued → running → sent`;
   failures carry the reason, straight from the committed entry.

## Delivery and identity

Outputs land in the very same shelf directory as channel wishes, under the wish's real `@id` —
but a wish addressed to the synthetic `mcp:` channel is **never posted publicly** (`publish` in
`apps/ai/shared/discord.ts` skips it): the tool result, the shelf path and the `@id` *are* the
delivery. `@id` tags are scoped to this front end's own wishes, exactly as they are scoped to one
channel on Discord.

The identity is `mcp:<hash>` derived from machine + OS user + wish directory, so it is stable
across restarts and distinct per wish file — the wish server and the relay hash the same pointer
from opposite ends. That single string reuses every per-user mechanism unchanged: the ledger's
one-draft lock, weekly and rate windows, and the advisor's sessions and rate ledger — the tools
run on the server's own advisor, keyed by that person id, the same store a channel wisher gets.

## Limits, honestly

- The wish server must already be running: it renders and owns the panes.
- No `/append` tool — re-sending the wording at the checkpoint is the same door the bot offers.
- `image` is a local path; nothing is fetched from URLs.
- Multi-host is out of scope: one driving process per shelf store (`gw.sqlite`), like the app
  itself — which is exactly why the tools are hosted by the server and relayed, not re-opened.
- MCP calls are answered one at a time; the model is not expected to pace itself against the
  windows. Rate and weekly limits are per wisher, and the synthetic `mcp:` wisher has its own, so
  neither the model nor a human crowds the other out, and no MCP wish costs a Discord message.
  Running into the model's own window comes back as a readable tool error — the same sentence the
  bot says — to wait out via `wish_status`, not a crash.
