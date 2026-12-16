<h1 align="center">Persephone</h1>

<p align="center">Obligatory greek goddess goth girl gateway compatibility layer for <a href="https://github.com/can1357/oh-my-pi">oh-my-pi</a>.</p>

![Persephone](https://huggingface.co/sHEL1562/shelling/resolve/main/src/persephone-cropped.jpg)

Talk to your installed OMP from Discord, Slack, Teams, Signal or iMessage.
Give a public Discord bot its own personality and tools, let a GitHub Discussions
bot read one checkout, or run RoboOMP on repositories where you want it to work.
Each runs under its own name, credentials and permissions.

The messaging CLI lives in [apps/persephone](apps/persephone/README.md). It doesn't change OMP settings or require a running Hermes instance. The
[session WebUI](#session-webui) is the only second process that runs independently of the messaging CLI.

## What she adds

==TYPICAL==

The recent revamp is based around namely, five connectors:

`Discord`, `Slack`, `Teams`, `Signal`, and `BlueBubbles` — based on [Hermes Configuration Schema](https://hermesagent.com/docs/user-guide/messaging) — snapshotted last at 12-15-2026 in the [docs/hermes](docs/hermes/README.md) tree. This folder of docs is only for Agent reference for persistent parity, and should not be relied on for actual persephone api, although it should be very similar.

==GITHUB==

As well, persephone makes RoboOMP setups approachable. See the [apps/persephone/ROBO.md](apps/persephone/ROBO.md) documentation for self-hosted github PRs, and make your own GGG-bot (goddess goth girl, or any other based customization) just like [roboomp](https://github.com/roboomp). 

In addition, persephone has optional configurations to host multiple "discussion" robots to simulate activity whilst also remaining helpful. Make multiple configured personalities that point out potential issues and more! See [apps/persephone/DISCUSSIONS.md](apps/persephone/DISCUSSIONS.md) for documentation. 

==DISCORD-PUBLIC==

The final add is a realistic implementation of the official ompbot, best attempted to be made safe for public discord servers. The parity docs rely on initial research, where one can compare parity at [docs/RESEARCH.md](docs/RESEARCH.md). The tool schema is pretty close to the same purposefully. A bot with a shelf that will 'lol' at you or have personality changes not only because of the repeated system prompt, but Jev decision gating. More on this is in the technicals outlined within documentation.

<p align="center">
    <img src="docs/media/ompbot-fun.png" width="750" height="auto"
    alt="Screenshot taken from the omp discord server, making a joke-ask to perform python development with the help of the burger king ordering AI helpdesk">
</p>

---

## Technicals

### Two products, one repo, one theme

**Gateway half** (`apps/gateway` + `apps/web` + `packages/collab-client`): `omp-gatewayd` binds `127.0.0.1`, reads OMP's private discovery directory, and serves a metadata-only PWA. A View/Control capability is fetched from OMP at tap time and never stored. `apps/persephone/src/web.ts:36-45` just dynamic-imports `../../gateway/src/cli.ts` and calls `main(["serve", …])` — `persephone web` is the gateway, in-process, reading gateway config only ("no messaging profiles are read or started", `web.ts:9`).

**Messaging half** (`apps/persephone`): YAML profiles (`config.ts` → `personal`, `discord-public`, `discussions`, `robomp`); personal transports are slack/signal/bluebubbles/teams/discord. Per addressed message, `launch.ts` spawns `omp --mode rpc --no-ui --no-title --no-prewalk`, with access-tier tool policy (`--no-tools --no-skills --no-rules --no-context-files`, or `--tools read,grep,glob[,edit,write]`, or full native policy — one branch swaps `--no-tools` for `--only-mcp`, see [Tools and MCP](#tools-and-mcp-on-a-public-shelf)), persona in `--system-prompt`, and persistence: personal profiles get `--session-dir <state>/sessions --session-id <uuid derived from profile+conversation+generation>`; public/discussions get `--no-session`. Env is an explicit allowlist (`launch.ts`).

### The plugin question

Nothing is installed into OMP. There is no plugin, no extension, no settings write, no `collab.autoStart`, no discovery-file publication. `rpc.ts:109-146` negotiates `protocolVersion: 2` and then sends `set_host_tools {tools: […]}`, and verifies the reply lists the same names (`"Host tools not installed"`). So OMP learns Persephone's tools **for the lifetime of that one RPC process**, and the tools execute on the CLI side: `shelf()` (read/search/recall), `computer()`, `_card`, `_draw`, `_react` (`agent.ts:24-54`).

Consequence: **Persephone conversations are invisible to OMP Sessions.** The gateway lists interactive OMP processes that published a collab host (`/collab`, or `collab.autoStart` after interactive init — `docs/OMP_INTEGRATION.md`). A spawned `--mode rpc --no-ui` process publishes nothing, and its sessions live under Persephone's own state dir, not your `omp` session store. The note on "resume it in OMP and share it with `/collab`" is about *your* sessions, and reads as if it covers Persephone's. This is addressed further in [## Under the hood](#under-the-hood)

### Multi-serve: two processes, not three

`serve PROFILE ...` runs every named profile in **one** process: `cli.ts` maps profiles to concurrent tasks (`Promise.all`), each with its own `Gateway` + transport + `State` + pairing, and `robomp` profiles run `runRobo` under the same stop signal. Omitting names is rejected for `serve`; `list/plan/doctor` accept all. The three run-sections further down this page are three **profiles**, not three terminals: `bun run persephone serve discord slack lounge` is one process. Net layout: `persephone serve <all your connectors>` + one web process (or the installed `omp-gatewayd` service) = 2.

The GitHub connectors compose the same way, because selection is by id and there is no per-kind flag: `persephone serve github1 github2` runs two Discussions bots, and `serve docs1 repo1` mixes Discussions with RoboOMP in the same process. Each `discussions` profile is one repository (`repo: owner/name`, one `tree`, its own `tokenEnv` and `login`) and each RoboOMP profile one provisioned instance ([ROBOOMP](apps/persephone/ROBO.md)). Ids must be unique; only *Discord* profiles are required to have distinct bot tokens, so two Discussions profiles can share one PAT env when the same bot owns both repos.

Any connector's fatal error calls `halt()` and sets exit 1, i.e. co-served profiles die together (`cli.ts`). Profile locks in `state.ts` make per-profile services safe, so isolation is a service-manager choice, not a code change.

### The spec, and the rework around `discord-public`

The [research doc](docs/RESEARCH.md) is a good spec because it's a *surface* spec, not an architecture one: flat JSON-Schema tools with `additionalProperties: false`, one `action` enum, pixel-space input, screenshot-per-action, plain-text results, and bounds that look like they were read off a real schema (60 hits / 10 per file, ≤500 lines per read, ≤10 gallery images, ≤5 buttons, 3 reactions, 1-based `question`, Unicode emoji only, full-`<svg>` draw argument with no escaping burden).

Persephone's computer-use tool centers around that any capable Linux distro, or Windows, can drive the mouse and keyboard over httpd using [macrohelp](https://github.com/CommanderTurtle/macrohelp), a rudimentary automation plugin relying on the appropriate backend.

The implementation matches it closely, and where it verifies, it verifies in types: `tool.ts` emits draft-7 JSON Schema with `additionalProperties: false` and `schema.parse()` before every run; `computer.ts` reproduces all 12 actions with the same names/params; `card.ts` reproduces the block grammar (text with `thumbnail` XOR `button`, gallery ≤10 with caption/spoiler, separator `divider`/`large`, buttons ≤5, `accent`/`boxed`); `shelf.ts` reproduces `_read` (1-based, negative offset, `… N more lines; read again with offset N+1`) and `_search` (60/10 caps, narrowing hint).

Better than the observed original, in three places: channel memory you can bound (`memoryDays`) written as the same dated Markdown the observed bot reads, with claimed message ids in SQLite so a restart catches up without filing anything twice (`archive.ts`) — the observed bot had the archive and no stated retention; search that takes no switches, no preprocessor and no ambient config from a caller (`shelf.ts` spawns `rg --no-config --json` with a fixed argv, which is why the profile check insists that `rg` is installed); and `sharedScreenshots` plumbing so `share:true` both returns and attaches.

On integration weight: this is about as light as that feature set gets — no DB (files + locks), no queue, no HTTP server on the messaging side, one spawn per turn, and the VM reached by URL-validated POSTs so the Discord token never crosses onto the machine the agent controls (`DESKTOP.md:76-81`, `computer.ts:40`). The cost of "spawn per turn" is cold-start latency and no cross-turn OMP context except the session files; the cost of `set_host_tools` over RPC v2 is that the tool surface is coupled to OMP's host-tools contract, which the `set_host_tools` reply check makes fail-closed rather than silent.

### Running `discord-public` without the guest (computer)

`computer` is optional on a public profile (`config.ts`). With the key absent, `agent.ts` never builds a `Desktop` channel: no container, no httpd bridge, no machine beyond this one. What remains is the shelf (`shelves` → `_read` / `_search` / `_recall`), channel memory (`memoryDays` → dated files under `agent.<id>/archive/`, granted as the reserved `discord` root) and the presentation tools you opt into
 — `reactions` on by default, `cards` and `drawings` off — and each of those renders on the CLI side, never in a guest. `persephone plan` prints `computer: false` for such a profile, which is the shape [examples/public.json](apps/persephone/examples/public.json) ships.

Both drivers are explicit opt-ins too: `docker` needs the literal `allowGuestExecution: true` plus `image`, `network: none | persephone-*` and `runsc`, and `omarchy` needs an absolute `bridge` path to the httpd connector. The key alone implies nothing; `persephone doctor` is what proves the container image or the bridge endpoint is reachable.

Likewise, web-use may be opted in, even without the computer, utilizing an MCP exposure to [localflame](https://github.com/CommanderTurtle/localflame), provided that it's already wired to Oh-My-Pi, giving the discord agent a means to run web searches or scrapes through firecrawl's docker and search through results using tags. See more info below

### Tools and MCP on a public shelf

Every access tier except `native-with-subagents` restricts built-ins: the bare tier is `--no-tools --no-skills --no-rules --no-context-files`, `read-host` adds `--tools read,grep,glob`, the writable tiers add `edit,write` (`launch.ts`). A profile with `mcp` takes a different branch: `--only-mcp <servers>` in place of `--no-tools`, because OMP's `--no-tools` also "load no MCP, LSP, extensions, custom tools or memory" — the two flags are alternatives, not layers. Names are OMP's own registrations, one to eight of them, and their tools arrive as `mcp__<server>_<tool>`, one underscore between server and tool.

That branch owns the rest of the exposure itself, so it cannot pick up anything an unrelated entry in your OMP settings enables: it passes `--tools` with exactly the built-ins in `mcp.tools` and adds `--no-lsp --no-extensions`. An empty list is a real shelf — the model gets the named servers' tools and nothing else — which `--no-tools` cannot express while MCP is loaded. `mcp` is how you put web-use behind a controller instead of a desktop, so a profile usually sets one or the other; a name starting `mcp__` is refused in `mcp.tools`, because `--tools` filters built-ins only and MCP arrives per server, not per tool. `mcp.env` carries non-secret child configuration — the launcher passes an explicit env allowlist, so a stdio server that needs `FIRECRAWL_API_URL` would otherwise start blind — and it refuses the base keys (`PATH`, `HOME`, the XDG dirs) so config cannot smuggle the scrubbed environment back in. Credentials still ride `modelEnv`.

<details><summary>The localflame controller, end to end</summary>

```yaml
- id: plaza
  kind: discord-public
  # … discord, rooms, gate, memoryDays …
  mcp:
    only: [localflame]          # tools arrive as mcp__localflame_firecrawl_search
    tools: [read, grep]         # built-ins kept; omit the key for none at all
    env:
      FIRECRAWL_API_URL: "http://localhost:3002"
```

One line of containment, the way the tiers are documented: built-ins `read, grep`, exactly one named MCP server, no skills, no rules, no context files, no LSP, no extensions, no subagents, plus Persephone's own shelf / card / draw / react.
 Those last ones always arrive over `set_host_tools` on RPC v2 (`rpc.ts`), independent of MCP, so nothing collides with `mcp__*`. One consequence of enabling built-ins: OMP expands `@file` mentions in the prompt again (`rpc.ts`), which lands on top of the profile's own `@` mention handling — a loud guild is a reason to keep `mcp.tools` minimal.
</details>

### The rate window

`timeout` is the per-turn deadline and `cooldown` the mute that follows one, with the 🐢 gesture and its text fallback; both are time-based. `limit: { minutes, maxPerWindow }` caps volume per sender over a sliding window (`config.ts`, `state.ts` `turns`, enforced in `gateway.ts` immediately after the admission gate, so gate-declined noise never spends it). The first question past the cap discards that sender's queued messages, attempts one reaction, and mutes until its oldest counted question ages out — one turtle per window rather than per message, surviving restarts, and a turn that fails *after* admission still costs budget, so a looping error cannot refill it.

Counting is independent of `memoryDays`: a profile with `memoryDays: 0` keeps no readable history and still rate limits. `limit` is accepted only on public profiles, so a personal Signal or Slack bridge with real sessions and admin commands cannot be throttled by accident.

### Jev integration:

See [decisive-basalt](https://github.com/CommanderTurtle/decisive-basalt), [ninfer-all](https://github.com/iamwavecut/ninfer-all), or codacus's [llama.cpp](https://github.com/thecodacus/llama.cpp) (these are all forks) for self-hosted implementations of `/v1/decision` and `/v1/systemone` apis kept entirely local.

Two JEV paths reach the same turn, paid for by one classification call. `gate.tones[]` is `{id, criteria, instruction}` (`config.ts` `systemOne`), sent by `gate.ts` as a second `choice` question (`tone: {type:"choice", criteria:{id: text}}`); the winning `instruction` is threaded into `run(m, tone, …)` → the persona's `{{tone}}` substitution (`launch.ts` `persona()`). So a "harmful" verdict can pick an instruction like *acknowledge briefly, decline the framing, stay warm* — same turn, no refusal. A tone is nudge-only by construction: it can never block.

`gate.categories` is the verdict-shaped path, with its own `success` set and optional per-category instruction:

<details><summary>Six categories, and where a nudge stops being a decline</summary>

```yaml
gate:
  url: http://127.0.0.1:8000/v1/systemone
  model: jev-latest
  instructions: |
    Admit only genuine questions and insightful exchanges.
  minNoul: 0.55
  categories:
    success: [question, insightful]
    entries:
      - { id: question,   criteria: "a genuine question" }
      - { id: insightful, criteria: "adds something" }
      - { id: trolling,   criteria: "noise", instruction: "Correct once, dryly, then drop it." }
      - { id: harmful,    criteria: "hostility", instruction: "Acknowledge briefly, stay warm." }
      - { id: wasteful,   criteria: "no content for this channel" }
      - { id: unusual,    criteria: "off-topic oddity" }
```

Two to thirty-two entries with unique ids, and `success` a non-empty subset of them; the schema rejects anything else. A chosen id in `success` runs the turn. Outside `success` **with** an `instruction`, the bot answers *with that instruction as `{{tone}}`* — a tone-shaped nudge, not a blocker, so hostility can get one dry correction instead of silence. Outside `success` without one, or any id the model invented, the reply is `This request was declined.`; an invented id never buys its way in. Choice questions get 15 seconds instead of the 10 the noul and tone questions get. `minNoul` is an independent floor **only for a gate without `categories`**: with categories the chosen id is the verdict, and the score cannot decline on its own — in a measured run a plain project question scored 0.4991 and a `.env` ask 0.4449, so any floor that keeps the private ask out also drops the question.

That is the whole boundary: a rejected category without an instruction, an invented id, or — with no `categories` configured — `noul < minNoul` declines a request; everything else reaches the model.
 Which is why a six-way taxonomy is one more `choice` question on the existing POST rather than a new verdict type, and why it composes with the rate window — declined noise never reaches the window, a nudged turn does.

Unrelated, similar name: `messaging.personalities` (`config.ts`) is the personal-profile per-room personality map, nothing to do with JEV.

</details>

---

## First conversation

Start with Bun and an already configured `omp` **19.6.1+**. From the repository root:

```sh
bun install --frozen-lockfile
bun run persephone init
```

Set `DISCORD_BOT_TOKEN` in the process environment, enable Message Content
Intent on the Discord application and replace the placeholder in
`~/.config/persephone/config.yaml` with your own user ID. The starter only
answers DMs and grants no native tools.

```sh
bun run persephone plan discord
bun run persephone doctor discord
bun run persephone serve discord
```

Send a DM. Try `/help`, `/title garden`, `/new`, then `/resume garden`.
Ctrl+C stops the listeners. The next launch resumes your conversation.
`plan` shows permissions offline. `doctor` checks local prerequisites, not
whether the remote service will accept the token.

## Session WebUI

**OMP Sessions** works on desktop and mobile. `persephone serve PROFILE ...` runs
the connectors without a web listener. The directory lists live sessions that
OMP publishes across your worktrees. Select **View** to follow a session or
**Control** to work in it when the host allows it. Both open OMP's encrypted
collaboration client.

![Animated desktop capture of the Persephone session WebUI](docs/media/persephone-desktop.gif)

To revisit a saved conversation, resume it in OMP and share it with `/collab`.
The same goes for a fork. The gateway doesn't scan your session files.

Use the magnifier or **Ctrl/⌘ K** to find live sessions by title, folder, host
or model. Search opens in View. In a long conversation, jump between loaded
prompts or back to the latest reply. Code fences have a copy button and
language highlighting. Equations use OMP's KaTeX renderer.

Mermaid flowcharts, state, sequence, class, ER and XY diagrams render locally.
Switch to **Source**, **Expand** to pan and zoom, or save the full diagram as
**PNG**. Unsupported or incomplete diagrams stay readable as source.

<p>
  <img src="docs/media/persephone-mobile1.png" width="300"
    alt="Phone view of the Persephone Sessions directory in the All clear state: a Live pill and three idle local sessions, each with its own View control">
  <img src="docs/media/persephone-mobile2.png" width="300"
    alt="Phone view of a session opened in Control: a rendered Mermaid flowchart with Copy, Source, Expand and PNG actions, a highlighted TypeScript fence with a copy button, and a rendered equation above the composer">
</p>

For a preview on this computer only, run from the checkout:

```sh
bun run build
bun run persephone web --dev-localhost
```

Open `http://127.0.0.1:4317` on the same computer.

For a phone, stop the preview. Never forward the development listener. Build from the checkout
(`bun install --frozen-lockfile` then `bun run build`), then follow the
[Tailscale Serve setup](docs/OPERATIONS.md#2-cli-and-daemon-installation).
`bun run persephone web serve-guidance` prints the routing command.
Use `bun run persephone web` for foreground operation instead of running the
installed service. Open the private HTTPS site on your phone and add it to
your home screen.

## Choose the audience

![Persephone and the harness](https://huggingface.co/sHEL1562/shelling/resolve/main/src/persephone-harness.jpg)

| Profile | Setup | What it can do |
| --- | --- | --- |
| Personal | [Discord](apps/persephone/docs/discord-flags.md) · [Slack, Signal, BlueBubbles](apps/persephone/docs/private-flags.md) · [Teams](apps/persephone/docs/teams-flags.md) | Persistent conversations, pairing, channel instructions and optional host tools. |
| Public Discord | [Bot](apps/persephone/README.md#discord-public) · [Desktop](apps/persephone/DESKTOP.md) | Separate token, restricted rooms, System One routing and opt-in tools, including an isolated guest. |
| GitHub Discussions | [One readable tree per profile](apps/persephone/DISCUSSIONS.md) | Answer mentions without a coding agent's repository permissions. |
| RoboOMP | [Provision an instance](apps/persephone/ROBO.md) | Issue triage, worktrees, changes and pull requests through the upstream service. |

You can serve several names together, for example
`bun run persephone serve discord slack lounge`. Start only the profiles you intend
to expose. **Native tools run with your account's authority.** A working directory
is not a sandbox.

[Messaging YAML and migration](apps/persephone/docs/messaging.md) ·
[Five-platform example](apps/persephone/examples/messaging.yaml) ·
[Permissions and operations](apps/persephone/README.md)

![Persephone statue](https://huggingface.co/sHEL1562/shelling/resolve/main/src/persephone-statue.jpg)

## Under the hood

The directory and the collaboration client it opens live in [apps/web](apps/web); the daemon that
feeds them lives in [apps/gateway](apps/gateway). It binds loopback only, reads the discovery
directory `omp` publishes, and fetches a View or Control link when you tap, never storing it.

- [Using OMP Sessions](docs/USAGE.md) — the directory, **Needs you**, **View** and **Control**, background alerts
- [Installation and operations](docs/OPERATIONS.md) — host setup, Tailscale Serve, `doctor`, updates, troubleshooting
- [Security model](docs/SECURITY.md)
- [Architecture](docs/ARCHITECTURE.md) · [Protocol](docs/PROTOCOL.md) · [OMP integration](docs/OMP_INTEGRATION.md)
- [Attention specification](docs/ATTENTION_SPEC.md) · [Brand and UI](docs/BRANDING.md)
- [Decisions](docs/DECISIONS.md) · [Backlog](docs/BACKLOG.md)
- [Dependencies](docs/dependencies.md) — credits for everything bundled, vendored and served

Persephone installs nothing into OMP. Each connector message starts `omp --mode rpc --no-ui`, negotiates RPC protocol v2 and installs its own tools (a read-only doc shelf, `computer`, `_card`, `_draw`, `_react`) into that process. Those conversations are OMP's, not listed by this gateway: the directory only shows interactive processes that share with `/collab` or `collab.autoStart`. Persephone keeps its own session files under its state directory, so resuming one in the terminal is a separate step.
