The following document is a conversation with @omp (the omp-bot in omp's official community discord). It's a complex computer-use adapter bot, safe for large public servers that are already moderated to some degree (obviously, spamming the bot in general is bad). It comes with very basic tools. Upon asking the bot itself, it has simply a "shelf" of docs it can reference, a discord chat db it can call (to avoid persistent memory bloat), a basic computer VM it talks to via STDIN & STDOUT, and a drawing tool allowing it to emit `<svg></svg` drawings/objects on user request. The conversation verbatim follows, from the #ask-omp channel:

---

Can you probe your discord connector from within the PC? Spin up the computer because I was thinking of setting up a similar VM with my omp for discord and I'd like to learn the architecture.

---

Here's what I found when I probed it from inside the box. I only checked non-secret things and didn't dump the environment.

- **No Discord connector runs on the sandbox.** There's no bot or gateway process and nothing Discord-related in the process list, and the only token-like variable is the sandbox's own `ASCII_TOKEN`, which I left alone. The box is a plain Ubuntu desktop with Chrome, Bun, Docker, a cua-driver and a few agent tools.
- **The bot lives on a separate server.** The sandbox is only a tool the bot calls, so the Discord connection runs outside it. I can't see that side from here, and I don't know how it's built.
- **How I reach the box:** a command goes out as a tool call, runs here as the unprivileged `user`, and returns stdout and a screenshot. Nothing on the box calls Discord. The only thing that reaches Discord is my reply, which the bot server posts.

For your own setup, the split is:

1. **Connector:** a small always-on process (discord.js or discord.py) that receives mentions and posts replies. It runs on a cheap server and not on the VM.
2. **omp:** run it headless, with the connector passing it each message and sending back its reply. The omp docs cover non-interactive and RPC use, and I haven't checked those details here.
3. **VM:** a sandbox you give the agent as a tool, kept apart from the connector and its token.

Keeping the Discord token off the VM matters, because the agent can run arbitrary commands there.

I can poke at something specific on the box if you want, like the open ports or the installed tools.

---

Sure, because this does indeed sound like a sound architecture. It's really only stdout? How on earth do you drive the mouse and keyboard, or browser for that matter as an app in the machine? Is it more playwright-leaning toolcalls, or is it something much simpler like a mouse/keyboard input system with a keybindings registry?

---

Not only stdout: that line only described how shell commands come back. The GUI side is a separate path, and it's much closer to your "simple input system" guess than to Playwright.

- **Real desktop:** the box runs a real X11 session (Xorg under lightdm), with Chrome as an ordinary app on it. There's no headless browser and no CDP/Playwright harness that I can see. I didn't find Playwright installed, and Chrome isn't running with a remote-debugging port.
- **Input:** `xdotool` is installed, and a `cua-driver` daemon is running, listening on a unix socket (`/run/ascii-cua/driver.sock`). My computer tool's actions (click, type, key, scroll, drag) map onto that kind of synthetic input. I can't see the tool's internals from here, so I don't know exactly which layer sends which action.
- **Loop:** each action returns a fresh screenshot, and I pick coordinates from the image. It's screenshot in, pixel coordinates out, with no DOM and no selectors. That's why the tool says "look before clicking".
- **Shell:** `run` is a separate channel that returns plain stdout. That's the only part that's literally stdout.

For your own VM, a plain X11 desktop plus xdotool and a screenshot tool gets you most of the way. If you'd rather have structured browser control, you could add Playwright or CDP on top, but nothing here does that.

omp itself has a browser tool too, but I haven't checked how it's implemented. I can look in the source if you want.

---

I see, of course. So also you as an "App" in discord (what it looks like on my end), also reply to direct replies rather than simple mentions, and also have per-user memory. Most repos that implement this don't seem to have the same type of guardrails, which seems to make even less sense to me. So, technically, do you have a per user db for chat history, you think? Because obviously you get a guideline that I'm CommanderTurtle and might even vaguely have data on previous session history, since it's been months since I `@`'d you

---

I can't see my own plumbing, so this is partly inference.

- **Replies vs mentions:** you can reply to me without an @ and I still get it. That's the Discord side deciding what to forward to me. Nothing on my shelf shows how.
- **Per-user db:** I don't see one. What I have is the shelf, and `discord/` is the server's public channel history as Markdown files. When someone refers to "earlier", I use `recall` to search those files by message text or author. It's a search over the public log, not a private per-user memory.
- **You:** I know who's asking because the message comes with your name attached. Anything I "remember" about you from months back would only be what I can find by searching the history for your messages. If you didn't post publicly, or the archive has gaps (it can be partial), I'd have nothing.

I can recall your old messages right now and show you what turns up, if you're curious.

---

I see, I see. So it's more just a markdown registry of the text data, and essentially ripgrep helping sort through the noise in markdown.
Mainly then, I'm focused on the vm tunnel presented as a toolcall, because browser-use in that very same vm you earlier just said is presented as a totally separate tool, correct?

---

Yep on both counts.

- **Memory:** it's a markdown archive of the public channel history, and `recall`/`search` are basically ripgrep-style lookups over it (recall just adds author and recency filters). No semantic layer or per-user db that I can see.
- **VM vs browser-use:** two different things, and I want to fix a mix-up. The sandbox I'm driving is *one* tool, `computer`, and Chrome is just an ordinary window inside it. I click it by pixel coordinates like any other app. The "browser tool" I mentioned is part of **omp** (the coding agent), not part of my toolset here, so it's a separate thing living in a different product. I don't have a browser-use tool alongside `computer`.

As for the tunnel, I only see the tool interface (actions in, screenshot or stdout out). Whatever transport sits between the bot server and the VM isn't visible to me, so I can't say how it's wired.

If you want, I can look at how omp's browser tool is built in the source, since that's the one that might be Playwright-ish.

---

That's fine. Well what is the first layer of tools presented in computer, in technical terms and actual inputs accepted, assuming none is an expanded ribbon at first or taking deeper entries. What's the first layer of them you see?

---

The `computer` tool is a single function with an `action` enum, so the first layer is just that one field. The actions are:

- `screenshot`: no extra inputs, returns the current screen
- `click`, `double_click`, `right_click`, `move`: `x`, `y` in the screenshot's pixel space (scaled to 1280 wide)
- `drag`: `x`, `y` to start, `to_x`, `to_y` to release
- `scroll`: `direction` (up/down/left/right), `amount` in wheel clicks (default 5), and optionally `x`, `y`
- `type`: `text`, which types a string
- `key`: `keys`, a space-separated list of xdotool key names like `ctrl+l Return`
- `open`: `url`, an http(s) URL opened in Chrome
- `wait`: `seconds`, 1-10
- `run`: `command`, a bash command run as the user (60s max) that returns stdout and the exit code instead of a screenshot

There's also an optional `share` boolean on every action, which attaches the resulting screenshot to my reply.

Every action except `run` returns a fresh screenshot. There's no keybinding registry or app-level API: it's raw pointer and keyboard events plus pixels. The only structured entry points are `open`, which hands a URL to Chrome, and `run`, which gives me a shell. That's also how I can start GUI apps (`setsid -f app ...`) without clicking through a launcher.

I'm reading this from the tool schema I'm given, so I can't tell you what's underneath (the xdotool/cua-driver mapping I mentioned earlier is inference).

---

That's fine. It's actually a very eloquent setup when you look at it that way. But as you said, this is the one and only tool, `computer`. So, where do you find inference on "the computer is not up right now", etcetera? Or, for example, viewing the desktop in general if it's active, yourself? As, the former I'd guess could be done with plain system prompt, and the latter I'd guess is simply via calling `share` boolean regardless if intent is to share, since it would then print an image for you but also the user

---

You've got the `share` part right. Every action except `run` hands me a fresh screenshot whether or not I attach it, so `screenshot` is how I look at the desktop. `share` only decides whether that same image also gets posted to the channel. I don't need a separate "peek" mechanism.

For "the computer is not up right now", I don't have a status endpoint or health probe as a tool, and none shows up in the `computer` schema. What I get is:

- **The tool description:** it says the machine sleeps after 20 idle minutes and takes up to a minute to wake on first use. So the sleep behavior is something I'm told up front, not something I detect.
- **Tool results:** when something is wrong, it comes back as an error or timeout from the call itself. My instructions mention "degraded health or timeouts" in that context, so I'd learn about it by trying an action and seeing it fail or hang.

So you're half right: the expected behavior is described in the prompt and tool text, and the actual state shows up in whatever the call returns. I can't poll "is it up?" without making a call, and the first call is also what wakes it.

I can't see how errors are produced on the server side, so whether there's a wrapper adding that wording is a guess.

---

So that's also partly the eloquent part. The literal only tool you have is `computer` and it seems to be a proprietary encoding for literally passing stdin to an unprivileged vm, and that includes nearly all things including even basic web/internet searches.
So, going back to the last nuance. `recall` and similarly omp's documentation, where do you get those? Is the documentation just a system prompt, or do you have a means of "ripgrepping" per-se, the documents on omp very similar to how `recall` works

---

Two corrections first, then the answer.

I said `computer` was my one tool, and that was wrong. It's one of several. The others are `_read`, `_search`, `_recall`, `_react`, `_card` and `_draw`. `computer` is the only one that touches the VM, and it's the only path to web browsing, which is why it carries so much.

The docs aren't in my system prompt. I have a "shelf", a read-only file tree with three roots:

- `omp/` is omp's source and docs, pinned to the latest release (v19.6.1 right now)
- `discord/` is the public channel history as Markdown
- `tern/` is Tern's changelog

Two tools work on the shelf:

- **`_read`** lists directories and reads files with line numbers and paging.
- **`_search`** is ripgrep over the shelf. It takes a regex and an optional path to narrow it, like `omp/docs`. It returns at most 60 matches, 10 per file.

For `recall`, I said earlier it was ripgrep-style lookups. It's actually a separate tool with its own filters: it takes a literal query and an author substring, and returns the newest complete matching messages in the `discord/` archive. I can't see how it's implemented, so "ripgrep-like" is just what the behavior looks like.

My system prompt only says where to look, something like "check omp/docs before answering". The content itself is fetched on demand, and the tools are scoped so they only reach the shelf. They can't read the sandbox VM, and the VM can't read the shelf.

---

Well, great. That actually makes sense. What are the rich inputs for the read, search, recall, react, card, and draw tools. Because this variable-defining json/yaml/toml style entryway is important when designing tools like this. You already went quite in depth on computer, so I find this very interesting. Draw I imagine is separate and relies on a meming style 'paint' implementation, so I wouldn't be surprised if it was a similar click and drag approach that computer has. And the shelf idea is brilliant, since it's basically just a memory bank that is audited and persistent, essentially being perfect for tree sitting tools like `read`, `search`, and `recall`

---

Here are the schemas as I'm given them. They're all flat JSON-schema objects with `additionalProperties: false`, so no nesting beyond `card`'s blocks.

- **`_read`**: `path` (required string, e.g. `omp/docs/models.md`, empty for the shelf root), `offset` (1-based first line, negative counts from the end), `limit` (lines to show, default 250, max 500). A directory path lists entries and a file path returns numbered lines.
- **`_search`**: `pattern` (required, Rust regex), `path` (optional folder or file to narrow to), `ignore_case` (boolean). It returns at most 60 matches, 10 per file.
- **`_recall`**: all optional. `query` is a case-insensitive literal, `author` is a substring of the actual author's name, `path` scopes it (`discord`, `discord/general`, a month file, or a thread file), and `limit` defaults to 10, max 30. It returns the newest matches first.
- **`_react`**: `emoji` (required, one unicode emoji) and `question` (the n of the question to react to, defaulting to the last). It's capped at three per reply.
- **`_card`**: `blocks` is required, plus optional `accent` (a `#RRGGBB` edge color), `boxed` and `spoiler`.
  - Each block has a `type` of `text`, `gallery`, `separator` or `buttons`.
  - `text` blocks take `text` (markdown) plus either a `thumbnail` or a single `button`.
  - `gallery` takes `images` (1-10, each with `image` and optional `caption` and `spoiler`).
  - `separator` takes `divider` and `large`.
  - `buttons` takes 1-5 link buttons, each with `label`, `url` and optional `emoji`.
- **`_draw`**: `svg` (required, a full `<svg>` document with a viewBox), `name` (file name, and drawing again with the same name replaces it) and `description` (alt text).

So `_draw` isn't a paint tool with click and drag. I write the whole SVG as text, it gets rendered to a PNG and shown back to me to check, and then it's attached to my reply. It's closer to a code-to-image function than to `computer`'s pointer events.

The shelf is read-only, so it's persistent and auditable, but it isn't a memory I write to. Anything I "learn" in a conversation only lasts as long as the archive happens to capture it.

---

Questions:

1. Is `ignore_case` actually a boolean? If so, that would imply it's literal. As in, literally a 0 or 1 defining case sensitivity. Not ignore_case "string" as in "ignore this one match"
2. Does `path` accept `.` , a curious question on if this would pull `./omp/` and `./tern/` simultaneously. We already narrowed that `recall` explicitly gates to the `./discord/` path, and is left out of `search` entirely. That `path` is it's own entry likewise in the *totally separate* `recall` tool, functioning identically.
3. If you react with unicode emojis, I imagine they're not a more-literal colon style discord emoji databank. You mentioned `question` when defining this tool as a literal argument defined by `n`,  so I imagine my `n` count is like 9 by this message currently, if it's 1-n style mapping. If it's 0-n it'd be helpful to know. As in my first message being n=0, or how it's defined.
4. Draw accepting a full `svg` is actually insanely epic. A whole stroked svg. So in this case, you said the argument for `svg` takes a full `<svg>something</svg>`, meanwhile `name` and `description` are legitimately just easy toolcalls. Since the svg is literally defined as a tool, this doesn't require backticking entry fields? i.e. `\<svg\>`? Because that always sucks when writing tools. Is it actually just an omp-type-safe tool entry, and the rich html/xml struc is fully "untainted" by escapes?

---

Going from the schemas as I see them:

1. **`ignore_case`** is a JSON boolean (`true`/`false`), not a string and not 0/1. It applies to the whole pattern, so it's literally "match case-insensitively", not "skip this one match". Omit it and the search is case-sensitive.

2. **`path` and `.`**: the description only says "directory or file, e.g. `omp/docs` or `discord/general`", and `_read` says "empty for the shelf itself". I haven't tried `.`, so I can't say whether it resolves. Leaving `path` out of `_search` is what searches everything under the shelf, `omp/`, `discord/` and `tern/` together. One correction to your framing: `_search` isn't walled off from `discord/`. Its description even says to search `discord/` for who said what. What `_recall` adds is the message-level view (complete blocks, newest first, author filter), and it can't leave `discord/`.

3. **`question`**: it's 1-based. The prompt labels questions `n="1"`, and this one is `n=1`. The "n count of 9" was a good guess, but `n` only numbers the questions batched into the current prompt, not every message in the channel. Emoji are plain unicode characters (👀 🔥 ✅), not `:name:` shortcodes, so no custom server emoji.

4. **`svg` escaping**: no escaping needed. The argument is a string in a JSON-style tool call, so I write the raw `<svg ...>...</svg>` as the value. The only escaping is the normal JSON kind, which the call format handles. The `<` you see in chat is just how messages get displayed to me. In my own tool calls and replies I write `<` and `>` normally.

Your fourth question got cut off in my view after "fully un…", so if there's more to it, send the rest.

---

Yeah this is very helpful. Lastly then, let's look into return fields for each of these calls, and how they're presented to you. Technically is the return messy, or already printed "nicely" from your opinion, when you get these calls back. Thing's like "svg" I imagine just have a returned "completed, true/false" basically handed back to you, plain "error" or "no error" effectively by meaning, just telling you if it was a success.
The other thing though, like how `computer` tools return, like `read`, `search`, and `recall`, I'd be very curious on.

1. Is `read` presenting linenumbers when further queried after the first tool success? Present that very same `omp/docs/models.md` and see if the linenumber or range returns for the compatibility flags for openai generalized provider settings.
2. Run a `search` for the text `comparison` and see if that flags way too much noise under *discord* rather than actual matches in docs. How does this noise get filtered if you were looking simply for docs in omp/tern shelves and not discord users saying the literal text? Or would, by inference, this be something later expanded when only the initial collapsed results are presented to you. I'd be curious on this behavior.
3. `json` escaping. So things like quoted arguments for sure are preceeded by escapes, very similar to "\n" cases when reading actual model chatlogs.
4. If you were to write out a codeblock, in parts, using simply the type tool in a literal notepad within the `computer` tool; would you guesstimate that you could pipe it via stdout to bash or even likewise write an automated json-escape struc script to prevent you from having to deal with backslashes when drawing in general? Could you pipe this to the other toolcall, even though one lives in 'computer' and the other lives in 'draw'?

---

I ran the `read` and `search` parts for real, but I'm not running part 4. The question text cut off before it finished, so I don't know what it asks.

**How results come back:** it's already printed as plain text, not a JSON object with fields. Nothing like `completed: true` shows up. A successful call just returns its output, and a failure comes back as text saying so. For `_draw` I get the rendered PNG shown back to me, and for `_react` a short confirmation. I only see what the harness chooses to print, so I can't say what the raw payload looks like underneath.

**1. `_read` line numbers:** yes, they're there on every call. The header looks like `omp/docs/models.md (lines 166-179 of 1539)`, then each line as `166| text`. The footer says `… 1360 more lines; read again with offset 180`, so paging hints come with the result. Very long lines are cut with a `…`. The "compatibility flags for the openai generalized provider" didn't land on one exact section. The nearest hits are the `type` section at lines 167-177 (where `api` defaults to `openai-completions`) and line 176, "generic OpenAI-compatible defaults". The per-engine rules live in `packages/catalog/src/compat/rules/providers/<type>.kdl`.

**2. `search` for `comparison`:** it didn't hit `discord/` at all. The first 60 matches were all under `omp/` (scripts, crates, benchmarks, a couple of docs), and it ended with "… more matches; narrow the pattern or path". Nothing filters out `discord/`. I just got lucky on ordering, and the cap cuts it off before the rest. Long lines are trimmed with `[... omitted end of long line]`. To keep Discord out, set `path` to `omp/docs` or `tern/`. There's no expansion step: you narrow and re-run. With no path set, a common word will drown in code and fixtures.

**3. JSON escaping:** I write tool arguments as structured values, and the harness handles the escaping. I don't hand-type `\"` or `\n` as a separate step. I can't see the wire format, so whether it's JSON underneath is inference.

If you re-send the rest of #4, I'll take it from there.

---

Sure here it is. It was just a small bit that got cut off it seems.

"""
4. If you were to write out a codeblock, in parts, using simply the type tool in a literal notepad within the computer tool; would you guesstimate that you could pipe it via stdout to bash or even likewise write an automated json-escape struc script to prevent you from having to deal with backslashes when drawing in general? Could you pipe this to the other toolcall, even though one lives in 'computer' and the other lives in 'draw'?
"""

---

Short version: the typing and piping part would work, but the last step wouldn't.

- **Typing a script in notepad:** `type` sends text as keystrokes, so I could write a script in a GUI editor. It's slower than `run`, though, which takes a bash command directly. A heredoc through `run` does the same job with no window.
- **A json-escape script:** easy to write. `python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))'` would do it, and the output comes back as stdout.
- **Piping into `_draw`:** this is where it breaks. The VM and `_draw` don't share anything. `_draw` takes its `svg` as an argument string that I write myself, and the render happens on a different side. Stdout from `run` only reaches me as text in the tool result. To get it into `_draw` I'd have to read it and re-emit it as the argument, which defeats the point of the script.
- **Why I wouldn't need it anyway:** I don't hand-escape backslashes for `_draw`. The harness handles the encoding, so a script would be solving a problem I don't have.

The sandbox can render an SVG itself, for example with a Python lib or Chrome, and I could screenshot the result. But that's a picture of a render, not the `_draw` tool.

---

(end)

### Conclusion: The discord bot makes these decisions purposefully:

- Shelf of omp/ and tern/ docs have priority over discord/ results when called from search instead of recall.
- The memory is stateless to avoid bloat. It remembers (probably) within a small given timeframe, especially small reply windows, then likely resets (guess, the bot has recall tools though, so of course it'll decide to use recall on its own if it's been a day or two)
- Tools like SVG are escape-safe, because they utilize the underlying omp harness. The read tool is likely a derivative of omp's own official tools rather than reinventing itself (guess)
- Objects in the vm are externalized, so things technically can't be piped out. However, the bot can do things in there and share the screen or manually write "based" on it totally fine.
- The tools, and things like computer-use, are kept especially simple purposefully. Browser-use in the VM is more similar to a point-and-click macro (mouse driving) versus any type of scripted playwright.
