# Wish GPU handoff

Run Wish on the **same Linux host and account** as the tmux server. Reserve two
dedicated, unsynchronized Bash or Zsh panes. Name them, or in each shell read its
exact ID with `echo "$TMUX_PANE"`: a pane is addressed the way you would address it
by hand, and it is resolved again before every action. Put each shell in its service
directory and source its venv. Run Basalt in the foreground in the first pane. Leave the other at an
empty prompt in `comfy_dir`. Do not type in either pane while Wish is running.
Never use OMP panes. These are ordinary service shells, not managed sessions.

Example Wish YAML fragment (replace both IDs, paths and arguments):

```yaml
comfy_dir: /srv/comfy
supervisor:
  basalt_pane: "%1"
  comfy_pane: "%2"
  basalt_command: ["bin/basalt", "serve", "--config", "basalt_config.json"]
  comfy_command: ["uv", "run", "main.py"]
  basalt_port: 8080
  # basalt_api_key_env: BASALT_API_KEY
  basalt_stop_seconds: 5 # after interrupting Basalt, before Comfy starts
  comfy_start_seconds: 5 # after starting Comfy, before the graph is submitted
  comfy_stop_seconds: 2 # after the result is posted, before Comfy is interrupted
  basalt_ready_seconds: 25 # held as reloading, so no wish interrupts the reload
  deadline_seconds: 150 # submission, render, output watch and post
  retry_seconds: 120 # Basalt is mid-decode for somebody else
  retry_attempts: 5
```

The commands are administrator-written argv, not shell scripts. Use direct
foreground commands, not aliases, pipelines, background jobs or secrets.
Wish sends each argv as a single shell-quoted literal line and Enter. Nothing
from Discord or a workflow is typed into either pane. The workflow client
runs separately. The only stop action is one gentle Ctrl+C per service.

- Use a [tmux](https://man.openbsd.org/tmux) version supporting `-N`,
  `pane_input_off` and `pane_synchronized`. Wish reads only the configured pane
  IDs' metadata and Linux process identities, not terminal output. It requires
  an interactive shell with job control, a direct foreground process, the
  expected executable and a readable Linux `/proc`. Changing panes or enabling
  synchronization can block recovery. A pane somebody scrolled into copy mode is
  not one of them: Wish leaves that mode with tmux's own mode command (`send-keys
  -X cancel`), which reaches neither shell, so a scroll wheel over the ComfyUI pane
  costs nothing instead of stalling the handoff and every recovery behind it.
- Bind Basalt's API directly to **127.0.0.1**. Wish verifies that the foreground
  process owns the listener before reading `GET /v1/status` and `GET /metrics`.
  Set the optional environment variable name if the API needs a bearer key.
  Busy, missing, incompatible or uncertain activity readings defer the request.
  These are snapshots, not a reservation: new work can arrive after the check.
  Wish never pauses admission, unloads a model through HTTP or forces an exit.
- After Basalt returns to the shell, Wish waits `basalt_stop_seconds`, starts
  Comfy, waits `comfy_start_seconds`, then hands the graph to the render and
  publish callback. `deadline_seconds` starts when Comfy is up and covers
  submission, the render, the output watch and the post; the callback must honor
  its abort signal. Afterwards Wish lets the export settle for
  `comfy_stop_seconds`, interrupts Comfy once, restarts Basalt and records
  `basalt_ready_seconds` of reload as held, so the next wish waits instead of
  interrupting a model that is still loading. If Basalt was busy, the wish is
  retried every `retry_seconds` up to `retry_attempts`, never a second request
  from the same person. A foreground process is a startup check, not proof the
  API is ready.

One handoff per account is allowed. A private lock, a recovery checkpoint and the
Basalt reload hold live under `~/.local/state/persephone-wish`, so several bot ids
sharing one ComfyUI and one Basalt take turns instead of fighting over the GPU.
That directory is fixed and deliberately not a configuration key: a messaging profile
on the same machine asks the same lock before spending a turn (`renderBusy`, in
[the connector](../../persephone/README.md#discord-public)) without either service being
told where the other keeps it. Two independent GPU handoffs on one account therefore mean
two users or two machines, not a second directory.
Restart Wish with the same settings and panes to complete cleanup without replaying
generation or posting. If shutdown stalls, the pane changes or startup is ambiguous,
inspect both services yourself: Wish will not repeat Ctrl+C, run over an unverified
job, or start Comfy again after it exited on its own. If manual repair is necessary,
first stop Wish, confirm Comfy is stopped and Basalt is running normally, then move
`recovery.json` (and `ready.json`, if a reload is still being held) aside before
retrying.
